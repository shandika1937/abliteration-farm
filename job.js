#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DIR = __dirname;
const FARMER = path.join(DIR, 'farmer.js');
const RC_SCRIPT = path.join(DIR, 'runcomputer.js');
const SETTINGS_FILE = path.join(DIR, 'settings.json');
const LOG_FILE = path.join(DIR, 'jobs.log');

function loadEnv() {
  const file = path.join(DIR, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv();

const TOKEN = process.env.BOT_TOKEN;
const FARM_BIN = process.env.FARM_BIN || '374355128';
const FARM_PROXY = process.env.FARM_PROXY || '';
const API = `https://api.telegram.org/bot${TOKEN}`;

const chatId = Number(process.argv[2]);
const messageId = process.argv[3] ? Number(process.argv[3]) : null;
const platformArg = String(process.argv[4] || 'abliteration').toLowerCase();
const PLATFORM = ['abliteration', 'runcomputer'].includes(platformArg) ? platformArg : 'abliteration';
const PLATFORM_NAME = PLATFORM === 'runcomputer' ? 'RunComputer.id' : 'Abliteration.ai';
const LOCK_FILE = path.join(DIR, `.running-${chatId}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function log(...a) {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.join(' ')}`;
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  try { console.log(line); } catch {}
}

async function tg(method, payload, timeoutMs = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    return await res.json();
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(t);
  }
}

async function sendRich(chat, html, keyboard = null) {
  const extra = keyboard ? { reply_markup: keyboard } : {};
  const r = await tg('sendRichMessage', { chat_id: chat, rich_message: { html }, ...extra });
  if (r.ok) return r.result;
  const r2 = await tg('sendMessage', { chat_id: chat, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  return r2.ok ? r2.result : null;
}

async function editRich(chat, mid, html, keyboard = null) {
  if (!mid) return false;
  const r = await tg('editMessageText', {
    chat_id: chat,
    message_id: mid,
    rich_message: { html },
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  return r.ok || /not modified/i.test(r.description || '');
}

function loadSettings() {
  try {
    const obj = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch { return {}; }
}

function fmtCard(card) {
  if (!card) return '-';
  return `<code>${esc(card.number)}</code>\nExp <code>${esc(card.expMonth)}/${esc(card.expYear)}</code> · CVC <code>${esc(card.cvc)}</code>`;
}

async function fetchCredits(apiKey) {
  if (!apiKey) return null;
  try {
    const r = await fetch('https://api.abliteration.ai/v1/credits', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json();
    if (j && j.data) {
      const total = Number(j.data.total_credits || 0);
      const usage = Number(j.data.total_usage || 0);
      return { total, usage, remaining: Math.max(0, total - usage) };
    }
  } catch {}
  return null;
}

function fmtCredit(c) {
  if (!c) return '-';
  const rem = Number(c.remaining || 0);
  return `💰 $${rem.toFixed(2)}`;
}

function resultHtml(acc, credit = null) {
  const isRC = PLATFORM === 'runcomputer' || acc.platform === 'runcomputer';
  if (isRC) {
    const key = acc.apiKey || acc.key || '-';
    const call = acc.call || null;
    const callText = call ? `${esc(acc.model || '-')} · HTTP ${esc(call.status)}` : '-';
    const lines = [
      '<h2>✅ FARM BERHASIL</h2>',
      '<blockquote>Akun <b>RunComputer.id</b> berhasil dibuat + API key aktif.</blockquote>',
      '<table bordered striped>',
      '<tr><th>Data</th><th>Detail</th></tr>',
      `<tr><td>Email Login</td><td><code>${esc(acc.email)}</code></td></tr>`,
      `<tr><td>API Key</td><td><code>${esc(key)}</code></td></tr>`,
      '<tr><td>Status</td><td>✅ Aktif</td></tr>',
      `<tr><td>Uji Call</td><td>${callText}</td></tr>`,
      '</table>',
    ];
    return {
      html: lines.join('\n'),
      keyboard: { inline_keyboard: [[{ text: '🔁 Farm Lagi', callback_data: 'farm:pick:runcomputer' }]] },
    };
  }
  const bought = acc.bought && acc.plan === 'developer';
  const lines = [
    '<h2>✅ FARM BERHASIL</h2>',
    `<blockquote>Akun <b>Abliteration.ai</b> berhasil dibuat. ${bought ? '<b>SUCCESS beli plan Developer</b> 🎉' : 'Plan Developer belum aktif.'}</blockquote>`,
    '<table bordered striped>',
    '<tr><th>Data</th><th>Detail</th></tr>',
    `<tr><td>Email Login</td><td><code>${esc(acc.email)}</code></td></tr>`,
  ];
  lines.push(`<tr><td>Password</td><td><code>${esc(acc.password || '-')}</code></td></tr>`);
  lines.push(`<tr><td>API Key</td><td><code>${esc(acc.apiKey || '-')}</code></td></tr>`);
  lines.push(`<tr><td>Plan</td><td>${bought ? '✅ Developer — SUCCESS' : esc(acc.plan || 'free')}</td></tr>`);
  lines.push(`<tr><td>Sisa Credit</td><td>${fmtCredit(credit || acc.credit)}</td></tr>`);
  if (acc.card) lines.push(`<tr><td>VCC (yang work)</td><td>${fmtCard(acc.card)}</td></tr>`);
  lines.push('</table>');
  if (acc.card) lines.push('<blockquote>VCC di atas yang berhasil dipakai untuk beli plan Developer.</blockquote>');
  return {
    html: lines.join('\n'),
    keyboard: { inline_keyboard: [[{ text: '🔁 Farm Lagi', callback_data: `farm:pick:${PLATFORM}` }]] },
  };
}

function failHtml(reason) {
  const pname = PLATFORM_NAME;
  let msg = String(reason || 'Unknown error');
  if (/RATE_LIMITED/i.test(msg)) {
    const m = msg.match(/wait (\d+)s/i);
    msg = m ? `Limit signup dari IP ini. Coba lagi dalam ${Math.ceil(Number(m[1]) / 60)} menit.` : 'Limit signup dari IP ini. Coba lagi nanti.';
  } else {
    msg = msg.slice(0, 300);
  }
  return {
    html: [
      '<h2>❌ FARM GAGAL</h2>',
      '<table bordered striped>',
      '<tr><th>Platform</th><th>Keterangan</th></tr>',
      `<tr><td>${esc(pname)}</td><td>${esc(msg)}</td></tr>`,
      '</table>',
    ].join('\n'),
    keyboard: { inline_keyboard: [[{ text: '🔁 Coba Lagi', callback_data: `farm:pick:${PLATFORM}` }]] },
  };
}

function runFarmer(extraArgs = [], onProgress = null) {
  return new Promise((resolve) => {
    const args = PLATFORM === 'runcomputer'
      ? [RC_SCRIPT, '--json', ...extraArgs]
      : [FARMER, '--count', '1', '--buy', '--bin', FARM_BIN, '--json', ...extraArgs];
    if (FARM_PROXY && PLATFORM !== 'runcomputer') args.push('--proxy', FARM_PROXY);
    const child = spawn(process.execPath, args, { cwd: DIR, env: process.env });
    let stdout = '';
    let stderr = '';
    let pending = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 45 * 60 * 1000);
    const handleLine = (line) => {
      if (!line) return;
      const pm = line.match(/^FARM_PROGRESS:(\{.*\})$/);
      if (pm) {
        if (onProgress) { try { onProgress(JSON.parse(pm[1])); } catch {} }
      } else {
        console.log('[farmer]', line);
      }
    };
    child.stdout.on('data', (d) => {
      const str = d.toString();
      stdout += str;
      pending += str;
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        handleLine(pending.slice(0, idx).trim());
        pending = pending.slice(idx + 1);
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      if (pending.trim()) handleLine(pending.trim());
      const m = stdout.match(/^(?:FARM|RC)_RESULT:(\{.*\})\s*$/m);
      if (m) { try { return resolve(JSON.parse(m[1])); } catch {} }
      resolve({ ok: false, error: (stderr || stdout || 'farmer exited without result').trim().split('\n').slice(-3).join(' | ') });
    });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
  });
}

function progressHtml(stage, etaSec) {
  const mins = Math.max(1, Math.ceil(Number(etaSec || 60) / 60));
  return [
    '<h2>⏳ FARMING...</h2>',
    '<table bordered striped>',
    `<tr><th>Platform</th><td>${PLATFORM_NAME}</td></tr>`,
    `<tr><th>Tahap</th><td>${esc(stage)}</td></tr>`,
    `<tr><th>Estimasi selesai</th><td>±${mins} menit lagi</td></tr>`,
    '</table>',
    `<blockquote>${PLATFORM === 'runcomputer' ? 'Bot membuat akun + API key RunComputer.id.' : 'Bot otomatis beli plan <b>Developer</b> setelah akun jadi.'}</blockquote>`,
  ].join('\n');
}

async function main() {
  if (!Number.isSafeInteger(chatId) || chatId === 0) throw new Error('bad chatId');
  try {
    log('job start chat', chatId, 'msg', messageId || '-', 'platform', PLATFORM);
    const progressState = { stage: 'Menyiapkan browser & proxy', etaSec: 240, lastEdit: 0, lastStage: '' };
    const maybeEdit = () => {
      if (!messageId) return;
      const now = Date.now();
      if (now - progressState.lastEdit < 4000 && progressState.stage === progressState.lastStage) return;
      if (now - progressState.lastEdit < 2500) return;
      progressState.lastEdit = now;
      progressState.lastStage = progressState.stage;
      editRich(chatId, messageId, progressHtml(progressState.stage, progressState.etaSec)).catch(() => {});
    };
    const onProgress = (p) => {
      if (p && p.stage) progressState.stage = p.stage;
      if (p && p.etaSec) progressState.etaSec = p.etaSec;
      log('progress:', progressState.stage, '| eta', progressState.etaSec + 's');
      maybeEdit();
    };
    let res = await runFarmer([], onProgress);
    log('run1 ok', res.ok, res.ok ? res.account?.email : String(res.error).slice(0, 120));

    if (!res.ok && /RATE_LIMITED/i.test(res.error || '')) {
      const m = String(res.error).match(/wait (\d+)s/i);
      const waitSec = Math.min(m ? Number(m[1]) : 1800, 2100);
      const mins = Math.max(1, Math.ceil(waitSec / 60));
      const firstDest = Number(loadSettings().resultChatId || chatId);
      const waitHtml = [
        '<h2>⏳ KENA LIMIT SIGNUP</h2>',
        `<blockquote>IP ini kena limit. Bot otomatis lanjut farm lagi dalam <b>${mins} menit</b>. Hasilnya nanti langsung dikirim ke <code>${esc(firstDest)}</code>.</blockquote>`,
      ].join('\n');
      await editRich(chatId, messageId, waitHtml);
      log('rate limited, waiting', waitSec, 's');
      await sleep((waitSec + 5) * 1000);
      progressState.stage = 'Lanjut farm setelah limit';
      progressState.etaSec = 240;
      res = await runFarmer(['--wait-rate-limit'], onProgress);
      log('run2 ok', res.ok, res.ok ? res.account?.email : String(res.error).slice(0, 120));
    }

    const destId = Number(loadSettings().resultChatId || chatId);
    if (res.ok && res.account) {
      const liveCredit = await fetchCredits(res.account.apiKey);
      const { html, keyboard } = resultHtml(res.account, liveCredit);
      let sent = await sendRich(destId, html, keyboard);
      if (!sent) sent = await sendRich(chatId, html, keyboard);
      log('result sent to', sent ? destId : 'failed', 'email', res.account.email);
      if (sent && sent.message_id) {
        const pin = await tg('pinChatMessage', { chat_id: sent.chat?.id || destId, message_id: sent.message_id, disable_notification: true });
        log('pin result', pin.ok ? 'ok' : 'failed: ' + (pin.description || pin.error || ''));
      }
      if (messageId) {
        if (destId !== chatId) await editRich(chatId, messageId, `<h2>✅ SELESAI</h2>\n<blockquote>Hasil farm sudah dikirim ke <code>${esc(destId)}</code>.</blockquote>`);
        else await editRich(chatId, messageId, '<h2>✅ SELESAI</h2>\n<blockquote>Hasil farm sudah dikirim di pesan bawah.</blockquote>');
      }
    } else {
      const { html, keyboard } = failHtml(res.error);
      let sent = await sendRich(destId, html, keyboard);
      if (!sent) await sendRich(chatId, html, keyboard);
      log('fail sent to', sent ? destId : 'failed', 'err', String(res.error).slice(0, 120));
      if (messageId) await editRich(chatId, messageId, '<h2>❌ SELESAI</h2>\n<blockquote>Farm gagal, detail ada di pesan bawah.</blockquote>');
    }
  } catch (e) {
    log('job error', e.message);
    await sendRich(chatId, `<h2>❌ FARM GAGAL</h2>\n<blockquote>${esc(e.message.slice(0, 250))}</blockquote>`);
  } finally {
    try { fs.unlinkSync(LOCK_FILE); } catch {}
  }
}

fs.writeFileSync(LOCK_FILE, String(process.pid));
main().then(() => process.exit(0));

#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const proxyPool = require('./proxyPool');

const DIR = __dirname;
const FARMER = path.join(DIR, 'farmer.js');
const ACCESS_FILE = path.join(DIR, 'access.json');
const SETTINGS_FILE = path.join(DIR, 'settings.json');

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
const OWNER_ID = Number(process.env.OWNER_ID || 8594510495);
const FARM_BIN = process.env.FARM_BIN || '374355128';
const FARM_PROXY = process.env.FARM_PROXY || '';
const API = `https://api.telegram.org/bot${TOKEN}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const running = new Set();

function loadAccess() {
  try {
    const arr = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

function saveAccess(list) {
  const unique = [...new Set(list.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  fs.writeFileSync(ACCESS_FILE, JSON.stringify(unique, null, 2));
}

function loadSettings() {
  try {
    const obj = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveSettings(obj) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(obj, null, 2));
}

function isAllowed(id) {
  return Number(id) === OWNER_ID || loadAccess().includes(Number(id));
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

async function sendRich(chatId, html, keyboard = null, replyTo = null) {
  const extra = {};
  if (keyboard) extra.reply_markup = keyboard;
  if (replyTo) extra.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  const r = await tg('sendRichMessage', {
    chat_id: chatId,
    rich_message: { html },
    ...extra,
  });
  if (r.ok) return r.result;
  log('sendRichMessage fallback:', (r.description || r.error || '').slice(0, 120));
  const r2 = await tg('sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra,
  });
  return r2.ok ? r2.result : null;
}

async function editRich(chatId, messageId, html, keyboard = null) {
  const r = await tg('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    rich_message: { html },
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  if (r.ok) return true;
  if (/not modified/i.test(r.description || '')) return true;
  return false;
}

function kb(rows) {
  return { inline_keyboard: rows };
}

function menuKeyboard() {
  return kb([
    [{ text: '🚀 Abliteration.ai', callback_data: 'farm:pick:abliteration' }],
    [{ text: '🖥 RunComputer.id', callback_data: 'farm:pick:runcomputer' }],
  ]);
}

function platformName(platform) {
  return platform === 'runcomputer' ? 'RunComputer.id' : 'Abliteration.ai';
}

function menuHtml() {
  return [
    '<h2>🌾 FARM ACCOUNT</h2>',
    '<blockquote>Pilih platform yang mau di-farm. Setelah pilih platform, akan muncul konfirmasi <b>Iya / Tidak</b> dulu.</blockquote>',
    '<table bordered striped>',
    '<tr><th>Platform</th><th>Status</th></tr>',
    '<tr><td>Abliteration.ai</td><td>Tersedia</td></tr>',
    '<tr><td>RunComputer.id</td><td>Tersedia</td></tr>',
    '</table>',
  ].join('\n');
}

async function showMenu(chatId, replyTo = null, editMessageId = null) {
  const html = menuHtml();
  if (editMessageId) {
    const ed = await editRich(chatId, editMessageId, html, menuKeyboard());
    if (ed) return true;
  }
  return sendRich(chatId, html, menuKeyboard(), replyTo);
}

function confirmHtml(platform) {
  const name = platformName(platform);
  const action = platform === 'runcomputer'
    ? 'Buat akun <b>RunComputer.id</b> baru + generate API key <code>rc_live_...</code>.'
    : 'Buat akun <b>Abliteration.ai</b> baru + auto beli plan <b>Developer</b> pakai VCC.';
  return [
    '<h2>❓ KONFIRMASI FARM</h2>',
    '<table bordered striped>',
    '<tr><th>Platform</th><th>Aksi</th></tr>',
    `<tr><td>${esc(name)}</td><td>${action}</td></tr>`,
    '</table>',
    '<blockquote>Yakin mau farm sekarang?</blockquote>',
  ].join('\n');
}

function confirmKeyboard(platform) {
  return kb([
    [{ text: '✅ Iya, Farm', callback_data: `farm:confirm:${platform}` }],
    [{ text: '❌ Tidak', callback_data: 'farm:menu' }],
  ]);
}

async function showConfirm(chatId, platform, editMessageId = null, replyTo = null) {
  const html = confirmHtml(platform);
  const keyboard = confirmKeyboard(platform);
  if (editMessageId) {
    const ed = await editRich(chatId, editMessageId, html, keyboard);
    if (ed) return true;
  }
  return sendRich(chatId, html, keyboard, replyTo);
}

function fmtCard(card) {
  if (!card) return '-';
  return `<code>${esc(card.number)}</code>\nExp <code>${esc(card.expMonth)}/${esc(card.expYear)}</code> · CVC <code>${esc(card.cvc)}</code>`;
}

function resultHtml(acc, credit = null) {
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
  const rem = credit ? credit.remaining : (acc.credit ? acc.credit.remaining : null);
  lines.push(`<tr><td>Sisa Credit</td><td>${rem == null ? '-' : '💰 $' + Number(rem).toFixed(2)}</td></tr>`);
  if (acc.card) lines.push(`<tr><td>VCC (yang work)</td><td>${fmtCard(acc.card)}</td></tr>`);
  lines.push('</table>');
  if (acc.card) lines.push('<blockquote>VCC di atas yang berhasil dipakai untuk beli plan Developer.</blockquote>');
  const keyboard = kb([
    [{ text: '🔁 Farm Lagi', callback_data: 'farm:pick:abliteration' }],
  ]);
  return { html: lines.join('\n'), keyboard };
}

function failHtml(reason) {
  let msg = String(reason || 'Unknown error');
  if (/RATE_LIMITED/i.test(msg)) {
    const m = msg.match(/wait (\d+)s/i);
    msg = m
      ? `Limit signup dari IP ini. Coba lagi dalam ${Math.ceil(Number(m[1]) / 60)} menit.`
      : 'Limit signup dari IP ini. Coba lagi nanti.';
  } else {
    msg = msg.slice(0, 300);
  }
  const html = [
    '<h2>❌ FARM GAGAL</h2>',
    '<table bordered striped>',
    '<tr><th>Platform</th><th>Keterangan</th></tr>',
    `<tr><td>Abliteration.ai</td><td>${esc(msg)}</td></tr>`,
    '</table>',
  ].join('\n');
  return { html, keyboard: kb([[{ text: '🔁 Coba Lagi', callback_data: 'farm:pick:abliteration' }]]) };
}

function runFarmer() {
  return new Promise((resolve) => {
    const args = [FARMER, '--count', '1', '--buy', '--bin', FARM_BIN, '--json'];
    if (FARM_PROXY) args.push('--proxy', FARM_PROXY);
    const child = spawn(process.execPath, args, { cwd: DIR, env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 8 * 60 * 1000);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      const m = stdout.match(/^FARM_RESULT:(\{.*\})\s*$/m);
      if (m) {
        try { return resolve(JSON.parse(m[1])); } catch {}
      }
      resolve({ ok: false, error: (stderr || stdout || 'farmer exited without result').trim().split('\n').slice(-3).join(' | ') });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
  });
}

async function handleRun(chatId, messageId, userId, platform = 'abliteration') {
  if (!isAllowed(userId)) return;
  platform = ['abliteration', 'runcomputer'].includes(platform) ? platform : 'abliteration';
  const pname = platformName(platform);
  const lockFile = path.join(DIR, `.running-${chatId}`);
  if (running.has(chatId) || fs.existsSync(lockFile)) {
    return editRich(chatId, messageId, [
      '<h2>⏳ MASIH JALAN</h2>',
      '<blockquote>Farm sebelumnya belum selesai. Tunggu hasilnya ya.</blockquote>',
    ].join('\n'));
  }
  running.add(chatId);
  try {
    const status = [
      '<h2>⏳ FARMING...</h2>',
      '<table bordered striped>',
      `<tr><th>Platform</th><td>${esc(pname)}</td></tr>`,
      '<tr><th>Tahap</th><td>Menyiapkan browser & proxy</td></tr>',
      '<tr><th>Estimasi selesai</th><td>±4 menit lagi</td></tr>',
      '</table>',
      `<blockquote>${platform === 'runcomputer' ? 'Bot membuat akun + API key RunComputer.id.' : 'Bot otomatis beli plan <b>Developer</b> setelah akun jadi.'}</blockquote>`,
    ].join('\n');
    let statusMsgId = messageId || null;
    let edited = false;
    if (statusMsgId) edited = await editRich(chatId, statusMsgId, status);
    if (!edited) {
      const sent = await sendRich(chatId, status);
      statusMsgId = sent?.message_id || null;
    }

    fs.writeFileSync(lockFile, 'spawning');
    const logFd = fs.openSync(path.join(DIR, 'jobs.log'), 'a');
    const child = spawn(process.execPath, [path.join(DIR, 'job.js'), String(chatId), String(statusMsgId || ''), platform], {
      cwd: DIR,
      env: process.env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    log('farm job spawned for', chatId, 'pid', child.pid);
  } catch (e) {
    try { fs.unlinkSync(lockFile); } catch {}
    const { html, keyboard } = failHtml(e.message);
    await sendRich(chatId, html, keyboard);
  } finally {
    setTimeout(() => running.delete(chatId), 1500);
  }
}

async function handleUpdate(u) {
  if (u.message) {
    const msg = u.message;
    const text = (msg.text || '').trim();
    const chatId = msg.chat.id;
    const fromId = msg.from?.id;
    const isOwner = fromId === OWNER_ID;

    if (/^\/setgb(@\w+)?(\s|$)/i.test(text)) {
      if (fromId !== OWNER_ID) {
        return sendRich(chatId, '<h2>⛔ KHUSUS OWNER</h2>\n<blockquote>/setgb cuma bisa dipakai owner.</blockquote>', null, msg.message_id);
      }
      const arg = text.split(/\s+/)[1];
      const settings = loadSettings();
      if (!arg) {
        const cur = settings.resultChatId;
        return sendRich(chatId, [
          '<h2>⚙️ TUJUAN HASIL FARM</h2>',
          '<table bordered striped>',
          '<tr><th>Setting</th><th>Nilai</th></tr>',
          `<tr><td>Tujuan saat ini</td><td>${cur ? `<code>${esc(cur)}</code>` : 'Belum diset (ikirim ke chat tempat /farm)'}</td></tr>`,
          '</table>',
          '<blockquote>Set dengan: <code>/setgb &lt;chat_id&gt;</code><br/>Matikan: <code>/setgb off</code></blockquote>',
        ].join('\n'), null, msg.message_id);
      }
      if (/^(off|reset|-)$/i.test(arg)) {
        delete settings.resultChatId;
        saveSettings(settings);
        return sendRich(chatId, '<h2>✅ TUJUAN HASIL DIRESET</h2>\n<blockquote>Hasil farm akan dikirim ke chat tempat <code>/farm</code> dipakai.</blockquote>', null, msg.message_id);
      }
      const target = Number(arg);
      if (!Number.isSafeInteger(target) || target === 0) {
        return sendRich(chatId, '<h2>ℹ️ FORMAT SALAH</h2>\n<blockquote>Pakai: <code>/setgb &lt;chat_id&gt;</code> (boleh minus untuk grup) atau <code>/setgb off</code></blockquote>', null, msg.message_id);
      }
      settings.resultChatId = target;
      saveSettings(settings);
      return sendRich(chatId, [
        '<h2>✅ TUJUAN HASIL DISET</h2>',
        '<table bordered striped>',
        '<tr><th>Setting</th><th>Nilai</th></tr>',
        `<tr><td>Hasil farm dikirim ke</td><td><code>${esc(target)}</code></td></tr>`,
        '<tr><td>Status</td><td>Aktif</td></tr>',
        '</table>',
        '<blockquote>Pastikan bot sudah ada di chat/grup tujuan itu ya.</blockquote>',
      ].join('\n'), null, msg.message_id);
    }

    if (/^\/(add|unadd)(@\w+)?(\s|$)/i.test(text)) {
      if (!isOwner) {
        return sendRich(chatId, '<h2>⛔ KHUSUS OWNER</h2>\n<blockquote>Perintah ini khusus owner.</blockquote>', null, msg.message_id);
      }
      const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, '');
      const arg = text.split(/\s+/)[1];
      const target = Number(arg);
      if (!arg || !Number.isSafeInteger(target) || target <= 0) {
        return sendRich(chatId, [
          '<h2>ℹ️ FORMAT SALAH</h2>',
          `<blockquote>Pakai: <code>${esc(cmd)} &lt;telegram_id&gt;</code></blockquote>`,
        ].join('\n'), null, msg.message_id);
      }
      const list = loadAccess();
      if (cmd === '/add') {
        if (target === OWNER_ID) {
          return sendRich(chatId, '<h2>ℹ️ INFO</h2>\n<blockquote>Itu ID owner, sudah punya akses penuh.</blockquote>', null, msg.message_id);
        }
        if (!list.includes(target)) { list.push(target); saveAccess(list); }
        return sendRich(chatId, [
          '<h2>✅ AKSES DITAMBAHKAN</h2>',
          '<table bordered striped>',
          '<tr><th>User ID</th><th>Status</th></tr>',
          `<tr><td><code>${esc(target)}</code></td><td>Aktif — bisa pakai /farm</td></tr>`,
          '</table>',
        ].join('\n'), null, msg.message_id);
      }
      const had = list.includes(target);
      saveAccess(list.filter((x) => x !== target));
      return sendRich(chatId, [
        '<h2>✅ AKSES DICABUT</h2>',
        '<table bordered striped>',
        '<tr><th>User ID</th><th>Status</th></tr>',
        `<tr><td><code>${esc(target)}</code></td><td>${had ? 'Dicabut' : 'Memang tidak ada di daftar'}</td></tr>`,
        '</table>',
      ].join('\n'), null, msg.message_id);
    }

    if (/^\/(farm|start)(@\w+)?(\s|$)/i.test(text)) {
      if (!isAllowed(fromId)) {
        return sendRich(chatId, '<h2>⛔ BELUM ADA AKSES</h2>\n<blockquote>Minta owner menambahkan ID kamu lewat <code>/add &lt;id&gt;</code>.</blockquote>', null, msg.message_id);
      }
      return showMenu(chatId, msg.message_id);
    }
    return;
  }

  if (u.callback_query) {
    const cq = u.callback_query;
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;
    const fromId = cq.from?.id;
    await tg('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

    if (!isAllowed(fromId)) {
      return tg('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Belum ada akses', show_alert: true }).catch(() => {});
    }

    const data = cq.data || '';
    if (data === 'farm:menu') return showMenu(chatId, null, messageId);
    const pickM = data.match(/^farm:(?:pick|run):(abliteration|runcomputer)$/);
    if (pickM) return showConfirm(chatId, pickM[1], messageId);
    const confirmM = data.match(/^farm:confirm:(abliteration|runcomputer)$/);
    if (confirmM) return handleRun(chatId, messageId, fromId, confirmM[1]);
  }
}

function startControlServer() {
  const port = Number(process.env.PORT) || 3000;
  log('starting control server, PORT env:', process.env.PORT || '(unset)', '->', port);
  const key = process.env.TRIGGER_KEY || '';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname !== '/trigger') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('farm bot ok');
    }
    if (!key || u.searchParams.get('key') !== key) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }
    const chat = Number(u.searchParams.get('chat') || loadSettings().resultChatId || -1005948804726);
    const runNow = u.searchParams.get('now') !== '0';
    const platform = ['abliteration', 'runcomputer'].includes(String(u.searchParams.get('platform') || '').toLowerCase())
      ? String(u.searchParams.get('platform')).toLowerCase() : 'abliteration';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, chat, platform, trigger: runNow }));
    if (runNow) handleRun(chat, null, OWNER_ID, platform).catch((e) => log('trigger error:', e.message));
  });
  server.on('error', (e) => log('control server error:', e.message));
  server.listen(port, '0.0.0.0', () => log('control server listening on', port));
}

function warmProxies() {
  const run = () => proxyPool.refreshIfStale(60 * 60 * 1000)
    .then((m) => log('proxy pool:', JSON.stringify(m)))
    .catch((e) => log('proxy refresh error:', e.message));
  setTimeout(run, 1500);
  setInterval(run, 30 * 60 * 1000);
}

async function main() {
  if (!TOKEN) throw new Error('BOT_TOKEN missing in .env');
  await tg('setMyCommands', { commands: [{ command: 'farm', description: 'Farm akun + auto beli plan Developer' }] }).catch(() => {});
  const me = await tg('getMe');
  log('bot online:', me?.result?.username || 'unknown', '| owner:', OWNER_ID);
  startControlServer();
  warmProxies();

  let offset = 0;
  while (true) {
    const res = await tg('getUpdates', {
      offset,
      timeout: 30,
      allowed_updates: ['message', 'callback_query'],
    }, 45000);
    if (!res.ok) {
      if (res.error) log('poll error:', res.error);
      await sleep(2500);
      continue;
    }
    for (const u of res.result || []) {
      offset = u.update_id + 1;
      handleUpdate(u).catch((e) => log('update error:', e.message));
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

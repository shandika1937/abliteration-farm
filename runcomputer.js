#!/usr/bin/env node
Object.defineProperty(process, 'platform', { value: 'linux' });

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mail = require('./tempmail');
const proxyPool = require('./proxyPool');

const CHROME = process.env.CHROME_PATH || '/data/data/com.termux/files/usr/bin/chromium-browser';
const SITE = 'https://runcomputer.id';
const RC_MODEL = process.env.RC_MODEL || '';
const RC_BASE = (process.env.RC_BASE || 'https://api.runcomputer.id/v1').replace(/\/+$/, '');
const OUT_DIR = __dirname;
const ACC_FILE = path.join(OUT_DIR, 'runcomputer-accounts.json');
const STATE_DIR = path.join(OUT_DIR, 'states');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
function progress(stage, etaSec) {
  try { console.log('FARM_PROGRESS:' + JSON.stringify({ stage, etaSec })); } catch {}
}
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const randStr = (n) => {
  const chars = 'abcdefghijkmnpqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
};

function parseArgs(argv) {
  const out = { json: false, proxy: process.env.PROXY || null, noProxy: false, headless: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--proxy') out.proxy = argv[++i];
    else if (a === '--no-proxy') out.noProxy = true;
    else if (a === '--headed') out.headless = false;
  }
  return out;
}

function parseProxy(p) {
  if (!p) return null;
  try {
    const u = new URL(p);
    const cfg = { server: `${u.protocol}//${u.host}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch { return { server: p }; }
}

async function launchBrowser(opts) {
  return chromium.launch({
    executablePath: CHROME,
    headless: opts.headless,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--ignore-certificate-errors',
      '--lang=en-US',
    ],
  });
}

async function newContext(browser, proxyStr) {
  const cfg = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    locale: 'en-US',
    timezoneId: 'Asia/Jakarta',
  };
  const pc = parseProxy(proxyStr);
  if (pc) cfg.proxy = pc;
  const ctx = await browser.newContext(cfg);
  await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  return ctx;
}

async function removePromo(page) {
  await page.evaluate(() => {
    document.querySelectorAll('#rcPromo,.rp-bg').forEach((e) => e.remove());
  }).catch(() => {});
}

async function getTurnstileToken(page, timeoutMs = 40000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tok = await page.evaluate(() => {
      const e = document.querySelector('[name=cf-turnstile-response]');
      return e ? e.value : '';
    }).catch(() => '');
    if (tok) return tok;
    await page.waitForTimeout(1500);
  }
  return '';
}

async function openAuth(page) {
  await removePromo(page);
  const opener = page.locator('[data-auth-open]').first();
  await opener.waitFor({ state: 'attached', timeout: 20000 });
  await opener.evaluate((el) => el.click()).catch(async () => { await opener.click({ force: true }).catch(() => {}); });
  await page.waitForTimeout(3500);
  await removePromo(page);
}

async function auth(page, action, body) {
  const raw = await page.evaluate(
    ([a, b]) => fetch('auth.php?action=' + a, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    }).then((r) => r.text()),
    [action, body]
  );
  try { return JSON.parse(raw); } catch { return { ok: false, raw: String(raw).slice(0, 200) }; }
}

async function farmOnce(opts) {
  const inbox = await mail.createInbox('emailnator', { emailType: 2 });
  const email = inbox.email;
  const password = null;
  log('runcomputer email:', email);
  let seenIds = new Set();
  try { seenIds = new Set((await mail.listMessages(inbox)).map((m) => m.id)); } catch {}

  const browser = await launchBrowser(opts);
  const ctx = await newContext(browser, null);
  const page = await ctx.newPage();
  page.setDefaultTimeout(45000);

  try {
    progress('Membuka RunComputer.id', 200);
    await page.goto(SITE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    await openAuth(page);

    progress('Menyelesaikan Turnstile', 170);
    let tok = await getTurnstileToken(page, 45000);
    log('turnstile token len:', tok.length);
    let sendResp = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!tok) tok = await getTurnstileToken(page, 20000);
      sendResp = await auth(page, 'send_code', { email, cf_token: tok });
      log('send_code attempt', attempt, JSON.stringify(sendResp).slice(0, 160));
      if (sendResp && sendResp.ok) break;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(5000);
      await openAuth(page);
      tok = await getTurnstileToken(page, 45000);
    }
    if (!sendResp || !sendResp.ok) throw new Error('send_code failed: ' + JSON.stringify(sendResp).slice(0, 160));

    progress('Menunggu kode verifikasi email', 130);
    const hit = await mail.waitForCode(inbox, seenIds, 180000, /runcomputer/i);
    if (!hit || !hit.code) throw new Error('OTP email tidak masuk');
    log('code:', hit.code);

    const verify = await auth(page, 'verify_code', { email, code: hit.code, name: 'Farm' });
    log('verify:', JSON.stringify(verify).slice(0, 160));
    if (!verify || verify.ok === false) throw new Error('verify_code failed: ' + JSON.stringify(verify).slice(0, 160));

    progress('Membuat API key', 70);
    await page.goto(SITE + '/dashboard.php', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4000);
    await removePromo(page);
    await page.evaluate(() => {
      const el = document.querySelector('#view-apikey');
      if (el) el.click();
    });
    await page.waitForTimeout(2000);
    await page.evaluate(() => {
      const el = document.querySelector('#btnKeyOpen');
      if (el) el.click();
    });
    await page.waitForTimeout(1200);

    const resp = await page.evaluate(async () => {
      const f = document.querySelector('#formKeyMulti');
      if (!f) return '__NO_FORM__';
      const fd = new FormData(f);
      fd.set('nama_key', 'farm');
      const r = await fetch(location.href, { method: 'POST', body: fd, credentials: 'same-origin' });
      return await r.text();
    });
    log('key resp len:', String(resp || '').length);
    const m = String(resp || '').match(/rc_live[A-Za-z0-9_\-]{10,}/);
    const key = m ? m[0] : null;
    if (!key) throw new Error('API key tidak ditemukan: ' + String(resp || '').replace(/\s+/g, ' ').slice(0, 160));

    progress('Uji call model gratis', 25);
    let model = RC_MODEL;
    if (!model) {
      try {
        const mr = await fetch(RC_BASE + '/models', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
        const mj = await mr.json();
        const ids = (mj.data || []).map((x) => x.id).filter(Boolean);
        model = ids.find((x) => /subq-savant-.*-free/i.test(x)) || ids.find((x) => /free/i.test(x)) || ids.find((x) => /auto/i.test(x)) || 'auto';
      } catch { model = 'auto'; }
    }
    let call = null;
    try {
      const cr = await fetch(RC_BASE + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }),
        signal: AbortSignal.timeout(90000),
      });
      const body = await cr.text();
      call = { status: cr.status, body: body.slice(0, 300) };
    } catch (e) {
      call = { status: 0, body: e.message.slice(0, 200) };
    }
    log('call:', JSON.stringify(call).slice(0, 120));

    progress('Menyimpan hasil', 5);
    const acc = {
      platform: 'runcomputer',
      email,
      password: null,
      apiKey: key,
      key,
      model,
      call,
      createdAt: new Date().toISOString(),
      status: 'account_created',
    };
    let list = [];
    try { list = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')); } catch {}
    if (!Array.isArray(list)) list = [];
    list.push(acc);
    fs.writeFileSync(ACC_FILE, JSON.stringify(list, null, 2));
    fs.mkdirSync(STATE_DIR, { recursive: true });
    await ctx.storageState({ path: path.join(STATE_DIR, `runcomputer-${randStr(6)}.json`) }).catch(() => {});
    return acc;
  } finally {
    await ctx.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let result = null;
  try {
    result = await farmOnce(opts);
  } catch (e) {
    result = null;
    log('ERROR:', e.message);
    if (opts.json) console.log('RC_RESULT:' + JSON.stringify({ ok: false, error: e.message }));
    if (!opts.json) process.exitCode = 1;
    return;
  }
  if (opts.json) console.log('RC_RESULT:' + JSON.stringify({ ok: true, account: result }));
  else console.log(JSON.stringify(result));
}

main().catch((e) => {
  if (process.argv.includes('--json')) console.log('RC_RESULT:' + JSON.stringify({ ok: false, error: e.message }));
  else console.error(e);
});

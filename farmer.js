#!/usr/bin/env node
Object.defineProperty(process, 'platform', { value: 'linux' });

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mail = require('./tempmail');
const proxyPool = require('./proxyPool');

const CHROME = process.env.CHROME_PATH || '/data/data/com.termux/files/usr/bin/chromium-browser';
const BASE = 'https://abliteration.ai';
const OUT_DIR = __dirname;
const ACCOUNTS_FILE = path.join(OUT_DIR, 'accounts.json');
const STATES_DIR = path.join(OUT_DIR, 'states');

function parseArgs(argv) {
  const out = {
    count: 1,
    buy: true,
    bin: '374355128',
    emailType: 3,
    maxEmailTries: 18,
    cardRetries: 3,
    proxy: process.env.PROXY || null,
    proxyFile: process.env.FARM_PROXY_FILE || null,
    noProxy: false,
    headless: true,
    waitRateLimit: false,
    password: null,
    keyName: 'farm',
    plan: 'developer',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--count') out.count = parseInt(next(), 10);
    else if (a === '--no-buy') out.buy = false;
    else if (a === '--buy') out.buy = true;
    else if (a === '--bin') out.bin = next();
    else if (a === '--email-type') out.emailType = parseInt(next(), 10);
    else if (a === '--max-tries') out.maxEmailTries = parseInt(next(), 10);
    else if (a === '--card-retries') out.cardRetries = parseInt(next(), 10);
    else if (a === '--proxy') out.proxy = next();
    else if (a === '--proxy-file') out.proxyFile = next();
    else if (a === '--no-proxy') out.noProxy = true;
    else if (a === '--headed') out.headless = false;
    else if (a === '--json') out.json = true;
    else if (a === '--wait-rate-limit') out.waitRateLimit = true;
    else if (a === '--password') out.password = next();
    else if (a === '--key-name') out.keyName = next();
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
  }
  return out;
}

function printHelp() {
  console.log(`Usage: node farmer.js [options]

  --count N            Number of accounts to create (default 1)
  --buy / --no-buy     Auto-buy Developer plan (default: buy)
  --bin PREFIX         Card BIN/prefix used to generate Amex card (default 374355128)
  --email-type N       Emailnator type: 1 domain, 2 +Gmail, 3 dotGmail (default 3)
  --proxy URL          Proxy for browser, e.g. http://user:pass@host:port
  --max-tries N        Max emails to try per account if policy-denied (default 6)
  --card-retries N     Max card attempts per checkout (default 3)
  --wait-rate-limit    Wait out 429 rate limit instead of aborting
  --password PASS      Fixed password (default random)
  --key-name NAME      API key name (default farm)
  --headed             Show browser
  --json               Print final result as FARM_RESULT:{json}
`);
}

const randInt = (n) => crypto.randomInt(0, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
function progress(stage, etaSec) { try { console.log('FARM_PROGRESS:' + JSON.stringify({ stage, etaSec })); } catch {} }

function genPassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const nums = '23456789';
  const special = '!@#$%^&*';
  const pick = (s) => s[randInt(s.length)];
  const all = upper + lower + nums + special;
  let p = pick(upper) + pick(lower) + pick(nums) + pick(special);
  while (p.length < 16) p += pick(all);
  return p.split('').sort(() => Math.random() - 0.5).join('');
}

function luhnCheck(s) {
  let sum = 0, dbl = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = +s[i];
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function luhnComplete(prefix, totalLen) {
  let digits = String(prefix);
  while (digits.length < totalLen - 1) digits += randInt(10);
  let sum = 0, dbl = true;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = +digits[i];
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  const chk = (10 - (sum % 10)) % 10;
  return digits + chk;
}

function genCard(bin) {
  const number = luhnComplete(bin, 15);
  const now = new Date();
  const expYear = String((now.getFullYear() + 2 + randInt(4)) % 100).padStart(2, '0');
  const expMonth = String(1 + randInt(12)).padStart(2, '0');
  const cvc = String(randInt(10000)).padStart(4, '0');
  if (!luhnCheck(number)) throw new Error('luhn generation failed');
  return { number, expMonth, expYear, cvc, bin: String(bin) };
}

async function en(method, p, body) {
  const res = await fetch(EMAIL_API + p, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`emailnator ${p} -> HTTP ${res.status}: ${text.slice(0, 120)}`); }
  if (!res.ok) throw new Error(`emailnator ${p} -> HTTP ${res.status}: ${JSON.stringify(json).slice(0, 160)}`);
  return json;
}

async function genEmail(type) {
  const r = await en('POST', '/api/generate-email', { ids: [type] });
  if (!r.email) throw new Error('emailnator returned no email: ' + JSON.stringify(r));
  return r.email;
}

async function messageIds(email) {
  const r = await en('POST', '/api/message-list', { email, limit: 20 });
  return (r.messages || []).map((m) => ({ ...m }));
}

function htmlToText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

function extractCode(text) {
  const plain = htmlToText(text);
  const m = plain.match(/\b(\d{6})\b/);
  if (m) return m[1];
  const m2 = String(text).match(/\b(\d{6})\b/);
  return m2 ? m2[1] : null;
}

async function waitForCode(email, seenIds, timeoutMs = 150000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msgs = await messageIds(email);
    const m = msgs.find((x) => !seenIds.has(x.id) && /abliteration/i.test(`${x.from} ${x.subject}`));
    if (m) {
      const full = await en('GET', '/api/message/' + encodeURIComponent(m.id));
      const code = extractCode(full.content || full.body || JSON.stringify(full));
      if (code) return code;
    }
    await sleep(3000);
  }
  return null;
}

function loadAccounts() {
  try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch { return []; }
}
function saveAccount(acc) {
  const list = loadAccounts();
  const idx = list.findIndex((a) => a.email === acc.email);
  if (idx >= 0) list[idx] = acc; else list.push(acc);
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2));
}

async function launch(opts) {
  return chromium.launch({
    executablePath: CHROME,
    headless: opts.headless,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--lang=en-US',
    ],
  });
}

function parseProxy(p) {
  if (!p) return null;
  try {
    const u = new URL(p);
    const cfg = { server: `${u.protocol}//${u.host}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch {
    return { server: p };
  }
}

async function newContext(browser, opts, storageState, proxyOverride = undefined) {
  const cfg = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    locale: 'en-US',
    timezoneId: 'Asia/Jakarta',
  };
  const proxyStr = proxyOverride !== undefined ? proxyOverride : (opts.noProxy ? null : opts.proxy);
  const pc = parseProxy(proxyStr);
  if (pc) cfg.proxy = pc;
  if (storageState) cfg.storageState = storageState;
  const ctx = await browser.newContext(cfg);
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  return ctx;
}

async function signup(page, email, password) {
  let signupResp = null;
  const onResp = async (r) => {
    if (r.url().includes('/auth/password/sign-up')) {
      try { signupResp = { status: r.status(), json: await r.json() }; } catch { signupResp = { status: r.status(), json: {} }; }
    }
  };
  page.on('response', onResp);

  await page.goto(BASE + '/sign-up', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(4000);
  await page.fill('input[name=email]', email);
  await page.click('button:has-text("Continue")');
  await page.waitForSelector('input[name=password]', { timeout: 30000 });
  await page.fill('input[name=password]', password);

  let token = '';
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(1500);
    token = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value || '');
    if (token) break;
  }
  if (!token) return { status: 'turnstile_failed' };

  await page.click('button:has-text("Create account")');
  for (let i = 0; i < 20 && !signupResp; i++) await page.waitForTimeout(500);
  page.off('response', onResp);

  if (!signupResp) return { status: 'no_response' };
  const code = signupResp.json?.error?.code;
  if (code === 'auth_policy_denied') return { status: 'denied' };
  if (code === 'rate_limited') {
    const form = signupResp.json?.error?.form || '';
    const m = form.match(/in (\d+) seconds/i);
    return { status: 'rate_limited', waitSeconds: m ? parseInt(m[1], 10) : 1800, form };
  }
  if (signupResp.status >= 400 || code) {
    return { status: 'error', form: signupResp.json?.error?.form || JSON.stringify(signupResp.json).slice(0, 200) };
  }
  return { status: 'ok', body: signupResp.json };
}

async function createApiKey(page, name) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto(BASE + '/console/api-keys', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(9000);
      const createBtn = page.getByRole('button', { name: /Create API key/i });
      await createBtn.waitFor({ state: 'visible', timeout: 40000 });
      await createBtn.click();
      await page.waitForTimeout(1200);
      await page.locator('input[name=name]').fill(name);

      let keyJson = null;
      const onResp = async (r) => {
        if (r.url().includes('/api-keys') && r.request().method() === 'POST') {
          try { keyJson = await r.json(); } catch {}
        }
      };
      page.on('response', onResp);
      await page.getByRole('button', { name: /^Create key$/i }).click();
      for (let i = 0; i < 40 && !keyJson; i++) await page.waitForTimeout(500);
      page.off('response', onResp);

      const secret = keyJson?.secret_key || keyJson?.api_key?.secret || keyJson?.api_key?.key || null;
      if (secret) return { secret, key: keyJson.api_key || null };
      lastErr = new Error('no secret_key in response: ' + JSON.stringify(keyJson).slice(0, 180));
    } catch (e) {
      lastErr = e;
    }
    log(`  API key attempt ${attempt} failed: ${lastErr.message.slice(0, 140)}`);
    await page.waitForTimeout(2500);
  }
  throw lastErr || new Error('failed to create API key');
}

async function getPlan(page) {
  try {
    return await page.evaluate(async () => {
      const s = await (await fetch('/api/console/v1/session')).json();
      const org = s.active_organization?.id;
      if (!org) return null;
      const b = await (await fetch(`/api/console/v1/organizations/${org}/billing/summary`)).json();
      return b.effective_plan?.slug || null;
    });
  } catch { return null; }
}

async function buyDeveloper(page, opts) {
  await page.goto(BASE + '/console/billing/plans', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(5000);

  let plan = await getPlan(page);
  if (plan === opts.plan) return { ok: true, already: true };

  await page.getByRole('button', { name: /Switch to Developer/i }).first().click();
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: /Switch to Developer/i }).last().click();

  let frame = null;
  for (let i = 0; i < 45; i++) {
    await page.waitForTimeout(1000);
    frame = page.frames().find((f) => f.url().includes('elements-inner-payment'));
    if (frame && (await frame.locator('input[name=number]').count().catch(() => 0))) break;
  }
  if (!frame) return { ok: false, error: 'payment element not found' };

  for (let attempt = 1; attempt <= opts.cardRetries; attempt++) {
    const card = genCard(opts.bin);
    log(`  card attempt ${attempt}: ${card.number} exp ${card.expMonth}/${card.expYear} cvc ${card.cvc}`);

    await frame.locator('input[name=number]').fill(card.number);
    await frame.locator('input[name=expiry]').fill(`${card.expMonth} / ${card.expYear}`);
    await frame.locator('input[name=cvc]').fill(card.cvc);
    await page.waitForTimeout(1800);

    const submitBtn = page.getByRole('button', { name: /Start Developer/i }).last();
    const enabled = !(await submitBtn.isDisabled());
    if (!enabled) {
      const txt = await frame.locator('body').innerText().catch(() => '');
      log('  form not ready:', txt.replace(/\s+/g, ' ').slice(0, 160));
      continue;
    }

    const applied = page.waitForResponse(async (r) => {
      if (!r.url().includes('/billing/change-plan') || r.request().method() !== 'POST') return false;
      try { return (await r.json()).status === 'applied'; } catch { return false; }
    }, { timeout: 35000 }).catch(() => null);

    await submitBtn.click({ force: true });
    const resp = await applied;
    await page.waitForTimeout(4000);
    plan = await getPlan(page);

    if (plan === opts.plan) {
      return { ok: true, card };
    }
    const tail = (await page.locator('body').innerText().catch(() => '')).slice(-400).replace(/\n+/g, ' | ');
    log('  payment not applied:', resp ? 'response seen' : 'no applied response', '|', tail.slice(-220));
  }
  return { ok: false, error: 'all card attempts failed' };
}

function buildMailPlan() {
  const specs = [
    { name: 'emailnator', emailType: 3 },
    { name: 'emailnator', emailType: 3 },
    { name: 'emailnator', emailType: 2 },
    { name: 'emailnator', emailType: 8 },
    { name: 'emailnator', emailType: 3 },
    { name: 'guerrillamail' },
    { name: 'maildrop' },
    { name: 'mail.tm' },
    { name: 'emailnator', emailType: 1 },
  ];
  for (let i = specs.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [specs[i], specs[j]] = [specs[j], specs[i]];
  }
  // keep dotGmail near the front: 50% of the time try it first
  const idx3 = specs.findIndex((x) => x.name === 'emailnator' && x.emailType === 3);
  if (idx3 > 0 && randInt(2) === 0) {
    const [it] = specs.splice(idx3, 1);
    specs.unshift(it);
  }
  return specs;
}

async function createOne(browser, opts) {
  let proxies = [];
  if (!opts.noProxy) {
    proxies = proxyPool.loadProxies();
    if (opts.proxy && !proxies.includes(opts.proxy)) proxies.unshift(opts.proxy);
  }
  // shuffle and cap proxies used for this account
  for (let i = proxies.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [proxies[i], proxies[j]] = [proxies[j], proxies[i]];
  }
  if (proxies.length > 10) proxies = proxies.slice(0, 10);
  const proxyPlan = [...proxies, null, null];
  const mailPlan = buildMailPlan();
  let lastRateLimited = null;
  let lastError = null;

  for (let tryNo = 1; tryNo <= opts.maxEmailTries; tryNo++) {
    const proxy = proxyPlan[(tryNo - 1) % proxyPlan.length];
    const spec = mailPlan[(tryNo - 1) % mailPlan.length];
    progress('Menyiapkan temp mail & proxy', 240);

    let inbox;
    try {
      inbox = await mail.createInbox(spec.name, { emailType: spec.emailType });
    } catch (e) {
      lastError = e;
      log(`  inbox ${spec.name} gagal: ${e.message.slice(0, 120)}`);
      continue;
    }
    const email = inbox.email;
    const password = opts.password || genPassword();
    log(`account try ${tryNo}: ${email} [${inbox.provider}${inbox.type ? ':' + inbox.type : ''}${proxy ? ' | ' + proxy : ' | direct'}]`);

    let seenIds = new Set();
    try {
      seenIds = new Set((await mail.listMessages(inbox)).map((m) => m.id));
    } catch {}

    let ctx;
    try {
      ctx = await newContext(browser, opts, undefined, proxy);
    } catch (e) {
      lastError = e;
      log('  context error:', e.message.slice(0, 120));
      continue;
    }
    const page = await ctx.newPage();
    page.setDefaultTimeout(45000);

    try {
      progress('Mendaftar akun Abliteration.ai', 210);
      const su = await signup(page, email, password);
      if (su.status === 'denied') {
        log('  policy denied (domain/alias kena Radar), coba temp mail / proxy lain');
        lastError = new Error('policy denied');
        await ctx.close();
        continue;
      }
      if (su.status === 'rate_limited') {
        lastRateLimited = su;
        await ctx.close();
        const hasNext = tryNo < proxyPlan.length;
        if (hasNext) {
          log(`  rate limited, rotate proxy/direct (${tryNo}/${proxyPlan.length})`);
          continue;
        }
        if (!opts.waitRateLimit) {
          throw new Error(`RATE_LIMITED: wait ${su.waitSeconds}s`);
        }
        log(`  rate limited, sleeping ${su.waitSeconds}s...`);
        await sleep((su.waitSeconds + 5) * 1000);
        tryNo--;
        continue;
      }
      if (su.status !== 'ok') {
        log('  signup failed:', JSON.stringify(su).slice(0, 200));
        lastError = new Error(su.form || su.status);
        await ctx.close();
        continue;
      }

      progress('Menunggu kode verifikasi email', 150);
      log('  verification email waiting...');
      const hit = await mail.waitForCode(inbox, seenIds, 150000);
      if (!hit || !hit.code) {
        log('  no verification code received');
        lastError = new Error('verification code timeout');
        await ctx.close();
        continue;
      }
      const code = hit.code;
      log('  code:', code);
      await page.locator('input[name=code]').fill(code);
      await page.waitForURL('**/console**', { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(5000);
      if (!page.url().includes('/console')) {
        log('  did not reach console:', page.url());
        lastError = new Error('console not reached');
        await ctx.close();
        continue;
      }

      const acc = {
        email,
        password,
        provider: inbox.provider,
        apiKey: null,
        plan: 'free',
        bought: false,
        card: null,
        proxy: proxy || null,
        createdAt: new Date().toISOString(),
        stateFile: null,
        status: 'account_created',
      };

      progress('Membuat API key', 90);
      try {
        const k = await createApiKey(page, `${opts.keyName}-${Date.now().toString(36)}`);
        acc.apiKey = k.secret;
        acc.keyId = k.key?.id || null;
        acc.status = 'api_key_created';
        log('  API key:', k.secret.slice(0, 12) + '...');
      } catch (e) {
        acc.apiKeyError = e.message.slice(0, 200);
        log('  API key error:', e.message.slice(0, 160));
      }

      if (opts.buy) {
        progress('Membeli plan Developer', 60);
        log('  buying Developer plan...');
        try {
          const r = await buyDeveloper(page, opts);
          if (r.ok) {
            acc.plan = opts.plan;
            acc.bought = true;
            acc.card = r.card || null;
            acc.status = 'plan_bought';
            log('  Developer plan active');
          } else {
            acc.buyError = r.error || 'unknown';
            log('  buy failed:', acc.buyError);
          }
        } catch (e) {
          acc.buyError = e.message.slice(0, 200);
          log('  buy error:', acc.buyError);
        }
      }

      progress('Mengecek sisa credit', 20);
      if (acc.apiKey) {
        try {
          const cr = await fetch('https://api.abliteration.ai/v1/credits', {
            headers: { Authorization: `Bearer ${acc.apiKey}` },
          });
          const cj = await cr.json();
          if (cj && cj.data) {
            acc.credit = {
              total: Number(cj.data.total_credits || 0),
              usage: Number(cj.data.total_usage || 0),
              remaining: Math.max(0, Number(cj.data.total_credits || 0) - Number(cj.data.total_usage || 0)),
            };
          }
        } catch (e) {
          log('  credit fetch failed:', e.message.slice(0, 100));
        }
      }

      progress('Menyimpan hasil', 5);
      fs.mkdirSync(STATES_DIR, { recursive: true });
      const safe = email.replace(/[^a-zA-Z0-9._-]/g, '_');
      const stateFile = path.join(STATES_DIR, `${safe}.json`);
      await ctx.storageState({ path: stateFile });
      acc.stateFile = path.relative(OUT_DIR, stateFile);
      saveAccount(acc);
      log(`done: ${email} | plan=${acc.plan} | key=${acc.apiKey ? acc.apiKey.slice(0, 10) + '...' : 'none'}`);
      await ctx.close();
      return acc;
    } catch (e) {
      await ctx.close().catch(() => {});
      if (/RATE_LIMITED/.test(e.message)) throw e;
      lastError = e;
      log('  attempt error:', e.message.slice(0, 200));
    }
  }
  if (lastRateLimited) {
    throw new Error(`RATE_LIMITED: wait ${lastRateLimited.waitSeconds || 1800}s`);
  }
  throw new Error(`failed after retries: ${lastError ? lastError.message : 'unknown'}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  log(`start: count=${opts.count} buy=${opts.buy} bin=${opts.bin} emailType=${opts.emailType}`);
  let browser = null;
  const done = [];
  let fatal = null;
  try {
    browser = await launch(opts);
    for (let i = 0; i < opts.count; i++) {
      log(`--- account ${i + 1}/${opts.count} ---`);
      try {
        done.push(await createOne(browser, opts));
      } catch (e) {
        log('ERROR:', e.message);
        if (/RATE_LIMITED/.test(e.message)) { fatal = e.message; break; }
        fatal = e.message;
      }
    }
    log(`finished ${done.length}/${opts.count}. Results saved to ${ACCOUNTS_FILE}`);
  } catch (e) {
    fatal = e.message;
    log('FATAL:', e.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  if (opts.json) {
    const payload = done.length
      ? { ok: true, account: done[0], accounts: done }
      : { ok: false, error: fatal || 'no account created' };
    console.log('FARM_RESULT:' + JSON.stringify(payload));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

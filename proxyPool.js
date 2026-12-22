'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DIR = __dirname;
const PROXY_FILE = process.env.FARM_PROXY_FILE || path.join(DIR, 'proxies.txt');
const META_FILE = path.join(DIR, 'proxies.meta.json');

const SOURCES = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all&ssl=all&anonymity=all',
  'https://www.proxy-list.download/api/v1/get?type=http',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://openproxylist.geonode.com/api/proxy-list?limit=300&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps',
];

function parseProxies(text, out) {
  const re = /\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/g;
  let m;
  while ((m = re.exec(String(text)))) out.add('http://' + m[0]);
}

async function fetchText(url, timeoutMs = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: ctl.signal,
    });
    if (!r.ok) return '';
    return await r.text();
  } catch {
    return '';
  } finally {
    clearTimeout(t);
  }
}

function checkProxy(proxy, timeoutSec = 8) {
  return new Promise((resolve) => {
    const args = ['-s', '-m', String(timeoutSec), '-x', proxy, '-o', '/dev/null', '-w', '%{http_code}', 'https://abliteration.ai/sign-up'];
    const c = spawn('curl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    c.stdout.on('data', (d) => { out += d.toString(); });
    c.on('close', () => {
      const code = parseInt(out.trim(), 10);
      finish(code >= 200 && code < 400);
    });
    c.on('error', () => finish(false));
    setTimeout(() => { try { c.kill('SIGKILL'); } catch {} finish(false); }, (timeoutSec + 2) * 1000);
  });
}

async function validatePool(proxies, { concurrency = 20, maxKeep = 60, maxCheck = 180 } = {}) {
  const candidates = proxies.slice(0, maxCheck);
  const good = [];
  let idx = 0;
  async function worker() {
    while (idx < candidates.length && good.length < maxKeep) {
      const p = candidates[idx++];
      const ok = await checkProxy(p);
      if (ok) {
        if (!good.includes(p)) good.push(p);
        if (good.length >= maxKeep) return;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return good;
}

function loadProxies() {
  const out = [];
  if (fs.existsSync(PROXY_FILE)) {
    for (const line of fs.readFileSync(PROXY_FILE, 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      out.push(/^https?:\/\//i.test(s) ? s : 'http://' + s);
    }
  }
  if (process.env.FARM_PROXIES) {
    for (const s of process.env.FARM_PROXIES.split(/[\s,]+/)) {
      const v = s.trim();
      if (v) out.push(/^https?:\/\//i.test(v) ? v : 'http://' + v);
    }
  }
  return [...new Set(out)];
}

async function refresh({ maxKeep = 60, maxCandidates = 250 } = {}) {
  const set = new Set();
  const results = await Promise.all(SOURCES.map((u) => fetchText(u)));
  for (const t of results) parseProxies(t, set);
  const all = [...set];
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  const good = await validatePool(all, { maxCheck: maxCandidates, maxKeep });
  if (good.length > 0) {
    fs.writeFileSync(PROXY_FILE, good.join('\n') + '\n');
  }
  const meta = { updatedAt: Date.now(), found: all.length, working: good.length };
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
  return meta;
}

async function refreshIfStale(maxAgeMs = 60 * 60 * 1000) {
  try {
    if (fs.existsSync(META_FILE)) {
      const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
      const list = loadProxies();
      if (meta.updatedAt && Date.now() - meta.updatedAt < maxAgeMs && list.length >= 5) return meta;
    }
  } catch {}
  return refresh();
}

module.exports = { loadProxies, refresh, refreshIfStale, validatePool, PROXY_FILE };

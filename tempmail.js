'use strict';

const EMAIL_API = 'https://www.emailnator.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randStr(n) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

async function jfetch(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs || 20000);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, ok: r.ok, text, json };
  } finally {
    clearTimeout(t);
  }
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

function extractCode(text) {
  const plain = htmlToText(text);
  const near = plain.match(/(?:code|kode|verification|verify|sign in|masuk)[^\d]{0,80}(\d{6})\b/i);
  if (near) return near[1];
  const m = plain.match(/\b(\d{6})\b/);
  if (m) return m[1];
  const raw = String(text || '').match(/\b(\d{6})\b/);
  return raw ? raw[1] : null;
}

function randomGmail() {
  const a = randStr(6 + Math.floor(Math.random() * 4));
  const b = randStr(6 + Math.floor(Math.random() * 4));
  const pos = 1 + Math.floor(Math.random() * (a.length - 2));
  return `${a.slice(0, pos)}.${a.slice(pos)}.${b}@gmail.com`;
}

const providers = {
  async emailnator(type = 3) {
    const r = await jfetch(`${EMAIL_API}/api/generate-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ids: [type] }),
    });
    if (!r.ok || !r.json?.email) throw new Error(`emailnator gen HTTP ${r.status}`);
    return { provider: 'emailnator', email: r.json.email, type };
  },

  async guerrillamail() {
    const r = await jfetch('https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en', { timeoutMs: 15000 });
    if (!r.ok || !r.json?.email_addr) throw new Error(`guerrillamail gen HTTP ${r.status}`);
    return { provider: 'guerrillamail', email: r.json.email_addr, sid: r.json.sid_token };
  },

  async maildrop() {
    const box = randStr(12);
    return { provider: 'maildrop', email: `${box}@maildrop.cc`, mailbox: box };
  },

  async mailtm() {
    const dr = await jfetch('https://api.mail.tm/domains', { timeoutMs: 12000 });
    const domains = dr.json?.['hydra:member'] || [];
    if (!domains.length) throw new Error('mail.tm has no domains');
    const domain = domains[0].domain || domains[0].domain_name;
    const email = `${randStr(10)}@${domain}`;
    const password = 'Farm' + randStr(12) + '!9a';
    await jfetch('https://api.mail.tm/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: email, password }),
    });
    const tr = await jfetch('https://api.mail.tm/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: email, password }),
    });
    if (!tr.ok || !tr.json?.token) throw new Error(`mail.tm token HTTP ${tr.status}`);
    return { provider: 'mail.tm', email, token: tr.json.token };
  },

  async randomgmail() {
    const email = randomGmail();
    return { provider: 'randomgmail', email };
  },
};

async function createInbox(providerName, opts = {}) {
  if (providerName === 'emailnator') return providers.emailnator(opts.emailType || 3);
  if (providerName === 'randomgmail') return providers.randomgmail();
  if (providerName === 'mail.tm') return providers.mailtm();
  const fn = providers[providerName];
  if (!fn) throw new Error('unknown mail provider: ' + providerName);
  return fn();
}

async function listMessages(inbox) {
  if (inbox.provider === 'emailnator') {
    const r = await jfetch(`${EMAIL_API}/api/message-list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: inbox.email, limit: 20 }),
    });
    return (r.json?.messages || []).map((m) => ({ id: m.id, from: m.from, subject: m.subject }));
  }
  if (inbox.provider === 'guerrillamail') {
    const r = await jfetch(`https://api.guerrillamail.com/ajax.php?f=check_email&seq=0&sid_token=${inbox.sid}`, { timeoutMs: 15000 });
    return (r.json?.list || []).map((m) => ({ id: String(m.mail_id), from: m.mail_from, subject: m.mail_subject }));
  }
  if (inbox.provider === 'maildrop') {
    const r = await jfetch('https://api.maildrop.cc/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `{ inbox(mailbox:"${inbox.mailbox}") { id headerfrom subject } }` }),
    });
    return (r.json?.data?.inbox || []).map((m) => ({ id: String(m.id), from: m.headerfrom, subject: m.subject }));
  }
  if (inbox.provider === 'mail.tm') {
    const r = await jfetch('https://api.mail.tm/messages?page=1', {
      headers: { Authorization: `Bearer ${inbox.token}` },
    });
    return (r.json?.['hydra:member'] || []).map((m) => ({ id: String(m.id), from: m.from?.address, subject: m.subject }));
  }
  if (inbox.provider === 'randomgmail') return [];
  return [];
}

async function fetchMessage(inbox, id) {
  if (inbox.provider === 'emailnator') {
    const r = await jfetch(`${EMAIL_API}/api/message/${encodeURIComponent(id)}`);
    return r.json?.content || r.text || '';
  }
  if (inbox.provider === 'guerrillamail') {
    const r = await jfetch(`https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(id)}&sid_token=${inbox.sid}`, { timeoutMs: 15000 });
    return r.json?.mail_body || '';
  }
  if (inbox.provider === 'maildrop') {
    const r = await jfetch('https://api.maildrop.cc/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `{ message(mailbox:"${inbox.mailbox}", id:"${id}") { html data headerfrom subject } }` }),
    });
    const m = r.json?.data?.message;
    return m ? `${m.html || ''} ${m.data || ''}` : '';
  }
  if (inbox.provider === 'mail.tm') {
    const r = await jfetch(`https://api.mail.tm/messages/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${inbox.token}` },
    });
    return r.json?.html || r.json?.text || '';
  }
  return '';
}

async function waitForCode(inbox, seenIds, timeoutMs = 150000, senderRegex = /abliteration/i) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const msgs = await listMessages(inbox);
      const hit = msgs.find((m) => !seenIds.has(m.id) && senderRegex.test(`${m.from || ''} ${m.subject || ''}`));
      if (hit) {
        const body = await fetchMessage(inbox, hit.id);
        const code = extractCode(body);
        if (code) return { code, messageId: hit.id };
      }
    } catch {}
    await sleep(3000);
  }
  return null;
}

module.exports = { createInbox, listMessages, waitForCode, extractCode };

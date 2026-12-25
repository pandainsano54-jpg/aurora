const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

const PORT = process.env.PORT || 3000;
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const REDIRECT_URI = process.env.REDIRECT_URI || 'https://web-production-40609698.up.railway.app/oauth/callback';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'Rocoserrano1';

const GUILD_ROLE_PAIRS = (process.env.GUILD_ROLE_PAIRS || '')
  .split(',').map(p => p.trim()).filter(Boolean)
  .map(p => { const [g, r] = p.split(':'); return { guild: g.trim(), role: r.trim() }; });

const BUYER_IDS = new Set(
  (process.env.BUYER_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
);

// ===== PERSISTENT STORAGE =====
const STATE_DIR = '/tmp/aurora_state';
const BUYERS_FILE = path.join(STATE_DIR, 'buyers.json');
const PENDING_FILE = path.join(STATE_DIR, 'pending.json');
const LAST_AUTH_FILE = path.join(STATE_DIR, 'last_auth.json');

try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (e) {}

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function saveJSON(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch (e) { console.error('save err', file, e.message); }
}

loadJSON(BUYERS_FILE, []).forEach(u => BUYER_IDS.add(u));
function saveBuyers() { saveJSON(BUYERS_FILE, [...BUYER_IDS]); }

// pendingAuths persistido a disco
let pendingAuths = new Map(Object.entries(loadJSON(PENDING_FILE, {})));
function savePending() {
  const obj = Object.fromEntries(pendingAuths);
  saveJSON(PENDING_FILE, obj);
}

// LAST AUTH — el último login exitoso (fallback si el state se pierde)
let lastAuth = loadJSON(LAST_AUTH_FILE, null);
function saveLastAuth(data) {
  lastAuth = data;
  saveJSON(LAST_AUTH_FILE, data);
}

// Limpiar expirados cada minuto
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [s, d] of pendingAuths) {
    if (now - d.ts > 15 * 60 * 1000) { pendingAuths.delete(s); changed = true; }
  }
  if (changed) savePending();
}, 60 * 1000);

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function checkMemberRole(uid) {
  if (GUILD_ROLE_PAIRS.length === 0) return true;
  for (const { guild, role } of GUILD_ROLE_PAIRS) {
    try {
      const r = await fetchWithTimeout(
        `https://discord.com/api/v10/guilds/${guild}/members/${uid}`,
        { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } },
        3000
      );
      if (!r.ok) continue;
      const member = await r.json();
      if (Array.isArray(member.roles) && member.roles.includes(role)) return true;
    } catch (e) { console.error('role err', e.message); }
  }
  return false;
}

// ===== ENDPOINTS =====
app.get('/', (_req, res) => res.type('text/plain').send('aurora backend ok · pending=' + pendingAuths.size + ' buyers=' + BUYER_IDS.size));

// VERIFY
function verifyHandler(req, res) {
  const uid = String(req.query.u || req.query.uid || req.query.user_id || '').trim();
  console.log('[verify] uid=' + uid + ' buyer=' + BUYER_IDS.has(uid));
  if (!uid) return res.type('text/plain').send('no');
  if (BUYER_IDS.has(uid)) return res.type('text/plain').send('ok');
  return res.type('text/plain').send('no');
}
app.get('/verify', verifyHandler);
app.post('/verify', verifyHandler);

// AUTH-URL
app.get('/auth-url', (_req, res) => {
  if (!DISCORD_CLIENT_ID) return res.status(500).json({ err: 'missing DISCORD_CLIENT_ID' });
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuths.set(state, { ts: Date.now(), uid: null });
  savePending();
  const url = new URL('https://discord.com/api/oauth2/authorize');
  url.searchParams.set('client_id', DISCORD_CLIENT_ID);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'identify');
  url.searchParams.set('state', state);
  console.log('[auth-url] state=' + state);
  res.json({ url: url.toString(), state });
});

// OAUTH CALLBACK
app.get('/oauth/callback', async (req, res) => {
  const { code, state } = req.query;
  console.log('[callback] state=' + state + ' code=' + (code ? 'yes' : 'no'));
  if (!code) return res.status(400).send('<h1>Error</h1><p>missing code</p>');

  try {
    const tokenRes = await fetchWithTimeout('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code, redirect_uri: REDIRECT_URI,
      }),
    }, 5000);
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      return res.status(400).send('<h1>Error</h1><pre>' + JSON.stringify(tokenData) + '</pre>');
    }

    const userRes = await fetchWithTimeout('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    }, 5000);
    const user = await userRes.json();
    console.log('[callback] uid=' + user.id + ' username=' + user.username);

    const hasRole = await checkMemberRole(user.id);
    const authorized = hasRole || BUYER_IDS.has(user.id);
    if (authorized) { BUYER_IDS.add(String(user.id)); saveBuyers(); }

    const authData = {
      ts: Date.now(),
      uid: user.id,
      username: user.username,
      avatar_url: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png` : '',
      authorized,
    };

    // Guardamos en TRES lugares para que /poll siempre lo encuentre:
    if (state) {
      pendingAuths.set(state, authData);
      savePending();
    }
    saveLastAuth(authData); // fallback global

    res.send(`<html><body style="background:#1a0a2a;color:#d8b4fe;font-family:sans-serif;text-align:center;padding:40px">
      <h1>✓ Aurora linked</h1>
      <p><b>${user.username}</b> · uid: ${user.id}</p>
      <p>${authorized ? '✓ authorized — regresa al launcher ya' : '✗ not a buyer — contacta soporte'}</p>
    </body></html>`);
  } catch (e) {
    console.error('[callback] err', e);
    res.status(500).send('<h1>Error</h1><pre>' + e.message + '</pre>');
  }
});

// POLL — chequea pendingAuths, luego lastAuth como fallback
app.get('/poll', (req, res) => {
  const state = req.query.state;
  
  // 1. Intenta por state
  if (state && pendingAuths.has(state)) {
    const data = pendingAuths.get(state);
    if (data.uid) {
      console.log('[poll] state match → uid=' + data.uid);
      return res.json({
        ok: true, uid: data.uid, username: data.username,
        avatar_url: data.avatar_url, authorized: data.authorized,
      });
    }
  }
  
  // 2. Fallback: ¿hubo login en los últimos 5 minutos?
  if (lastAuth && (Date.now() - lastAuth.ts) < 5 * 60 * 1000) {
    console.log('[poll] fallback → lastAuth uid=' + lastAuth.uid);
    return res.json({
      ok: true, uid: lastAuth.uid, username: lastAuth.username,
      avatar_url: lastAuth.avatar_url, authorized: lastAuth.authorized,
    });
  }
  
  // 3. Sigue pending
  console.log('[poll] pending state=' + state);
  res.json({ ok: false, pending: true });
});

// DIAGNOSE
app.get('/diagnose', async (req, res) => {
  const uid = req.query.u || req.query.uid;
  if (!uid) return res.status(400).json({ err: 'no uid' });
  const results = [];
  for (const { guild, role } of GUILD_ROLE_PAIRS) {
    try {
      const r = await fetchWithTimeout(
        `https://discord.com/api/v10/guilds/${guild}/members/${uid}`,
        { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } }, 3000
      );
      const body = r.ok ? await r.json() : null;
      results.push({ guild, role, status: r.status, has_role: body && Array.isArray(body.roles) && body.roles.includes(role) });
    } catch (e) { results.push({ guild, role, err: e.message }); }
  }
  res.json({ uid, buyer: BUYER_IDS.has(String(uid)), results });
});

// ADMIN
function requireAdmin(req, res, next) {
  const t = req.query.token || req.headers['x-admin-token'];
  if (t !== ADMIN_TOKEN) return res.status(401).json({ ok: false });
  next();
}
app.get('/admin/add', requireAdmin, (req, res) => {
  const uid = req.query.uid; if (!uid) return res.status(400).json({ ok: false });
  BUYER_IDS.add(String(uid)); saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});
app.get('/admin/remove', requireAdmin, (req, res) => {
  const uid = req.query.uid; if (!uid) return res.status(400).json({ ok: false });
  BUYER_IDS.delete(String(uid)); saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});
app.get('/admin/list', requireAdmin, (_req, res) => {
  res.json({ ok: true, buyers: [...BUYER_IDS] });
});
app.get('/admin/clear-pending', requireAdmin, (_req, res) => {
  pendingAuths.clear(); savePending();
  res.json({ ok: true });
});

app.listen(PORT, () => console.log('aurora OAuth server on', PORT, '· pending loaded=' + pendingAuths.size));

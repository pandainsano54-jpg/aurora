const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS para que el launcher no se atore
app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

// ===== CONFIG =====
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

const BUYERS_FILE = path.join('/tmp', 'buyers.json');
function loadBuyers() {
  try {
    const data = JSON.parse(fs.readFileSync(BUYERS_FILE, 'utf8'));
    data.forEach(u => BUYER_IDS.add(u));
  } catch (e) {}
}
function saveBuyers() {
  try { fs.writeFileSync(BUYERS_FILE, JSON.stringify([...BUYER_IDS], null, 2)); } catch (e) {}
}
loadBuyers();

// Cache de role checks (10 min)
const roleCheckCache = new Map();
const ROLE_CACHE_TTL = 10 * 60 * 1000;

// ===== HELPER (role check con timeout agresivo) =====
async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    return r;
  } finally { clearTimeout(timer); }
}

async function checkMemberRole(uid) {
  const cached = roleCheckCache.get(uid);
  if (cached && Date.now() - cached.ts < ROLE_CACHE_TTL) return cached.hasRole;

  for (const { guild, role } of GUILD_ROLE_PAIRS) {
    try {
      const r = await fetchWithTimeout(
        `https://discord.com/api/v10/guilds/${guild}/members/${uid}`,
        { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } },
        2500
      );
      if (!r.ok) continue;
      const member = await r.json();
      if (Array.isArray(member.roles) && member.roles.includes(role)) {
        roleCheckCache.set(uid, { ts: Date.now(), hasRole: true });
        return true;
      }
    } catch (e) {
      console.error('role check err', uid, e.message);
    }
  }
  roleCheckCache.set(uid, { ts: Date.now(), hasRole: false });
  return false;
}

// Enroll buyers en background (fire-and-forget)
function enrollInBackground(uid) {
  checkMemberRole(uid).then(hasRole => {
    if (hasRole) {
      BUYER_IDS.add(String(uid));
      saveBuyers();
      console.log('auto-enrolled', uid);
    }
  }).catch(() => {});
}

// ===== ENDPOINTS =====
app.get('/', (_req, res) => res.type('text/plain').send('aurora backend ok'));

// VERIFY — respuesta INSTANTÁNEA
function verifyHandler(req, res) {
  const uid = String(
    req.query.u || req.query.uid || req.query.user_id ||
    (req.body && (req.body.u || req.body.uid || req.body.user_id)) || ''
  ).trim();

  console.log('/verify uid=' + uid);

  if (!uid) return res.type('text/plain').send('no');

  // Cache hit → responde YA
  if (BUYER_IDS.has(uid)) {
    return res.type('text/plain').send('ok');
  }

  // Role cache hit → responde YA
  const cached = roleCheckCache.get(uid);
  if (cached && Date.now() - cached.ts < ROLE_CACHE_TTL) {
    if (cached.hasRole) {
      BUYER_IDS.add(uid);
      saveBuyers();
      return res.type('text/plain').send('ok');
    }
    return res.type('text/plain').send('no');
  }

  // No está en cache → responde "no" INMEDIATO y enrola en background
  enrollInBackground(uid);
  return res.type('text/plain').send('no');
}
app.get('/verify', verifyHandler);
app.post('/verify', verifyHandler);

// VERIFY FORZADO (espera role check — solo úsalo en OAuth flow)
app.get('/verify-strict', async (req, res) => {
  const uid = String(req.query.u || req.query.uid || '').trim();
  if (!uid) return res.type('text/plain').send('no');
  if (BUYER_IDS.has(uid)) return res.type('text/plain').send('ok');
  try {
    const hasRole = await checkMemberRole(uid);
    if (hasRole) {
      BUYER_IDS.add(uid);
      saveBuyers();
      return res.type('text/plain').send('ok');
    }
    return res.type('text/plain').send('no');
  } catch (e) {
    return res.type('text/plain').send('err');
  }
});

// ===== OAUTH =====
const pendingAuths = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [s, d] of pendingAuths) if (now - d.ts > 10 * 60 * 1000) pendingAuths.delete(s);
}, 60 * 1000);

app.get('/auth-url', (_req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuths.set(state, { ts: Date.now(), uid: null });
  const url = new URL('https://discord.com/api/oauth2/authorize');
  url.searchParams.set('client_id', DISCORD_CLIENT_ID);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'identify');
  url.searchParams.set('state', state);
  res.json({ url: url.toString(), state });
});

app.get('/oauth/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code || !state || !pendingAuths.has(state)) return res.status(400).send('bad request');
  try {
    const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code, redirect_uri: REDIRECT_URI,
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.status(400).send('token failed');

    const userRes = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const user = await userRes.json();
    const hasRole = await checkMemberRole(user.id);
    if (hasRole) { BUYER_IDS.add(String(user.id)); saveBuyers(); }

    pendingAuths.set(state, {
      ts: Date.now(),
      uid: user.id,
      username: user.username,
      avatar_url: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png` : '',
      authorized: hasRole,
    });

    res.send(`<html><body style="background:#1a0a2a;color:#d8b4fe;font-family:sans-serif;text-align:center;padding:40px"><h1>Aurora linked</h1><p>${user.username} — ${hasRole ? '✓ authorized' : '✗ not a buyer'}</p></body></html>`);
  } catch (e) {
    console.error('oauth err', e);
    res.status(500).send('err');
  }
});

app.get('/poll', (req, res) => {
  const state = req.query.state;
  if (!state) return res.status(400).json({ ok: false });
  const data = pendingAuths.get(state);
  if (!data || !data.uid) return res.json({ ok: false, pending: true });
  res.json({
    ok: true, uid: data.uid, username: data.username,
    avatar_url: data.avatar_url, authorized: data.authorized,
  });
});

// ===== ADMIN =====
function requireAdmin(req, res, next) {
  const t = req.query.token || req.headers['x-admin-token'];
  if (t !== ADMIN_TOKEN) return res.status(401).json({ ok: false });
  next();
}
app.get('/admin/add', requireAdmin, (req, res) => {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ ok: false });
  BUYER_IDS.add(String(uid)); saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});
app.get('/admin/remove', requireAdmin, (req, res) => {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ ok: false });
  BUYER_IDS.delete(String(uid)); saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});
app.get('/admin/list', requireAdmin, (_req, res) => {
  res.json({ ok: true, buyers: [...BUYER_IDS] });
});

app.listen(PORT, () => console.log('aurora backend on', PORT));

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ===== CONFIG =====
const PORT = process.env.PORT || 3000;
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const REDIRECT_URI = process.env.REDIRECT_URI || 'https://web-production-40609698.up.railway.app/oauth/callback';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'Rocoserrano1';

// GUILD_ROLE_PAIRS format: "guildId1:roleId1,guildId2:roleId2"
const GUILD_ROLE_PAIRS = (process.env.GUILD_ROLE_PAIRS || '')
  .split(',')
  .map(p => p.trim())
  .filter(Boolean)
  .map(p => {
    const [guild, role] = p.split(':');
    return { guild: guild.trim(), role: role.trim() };
  });

// BUYER_IDS format: "uid1,uid2,uid3"
const BUYER_IDS = new Set(
  (process.env.BUYER_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

const BUYERS_FILE = path.join('/tmp', 'buyers.json');
function loadBuyers() {
  try {
    const data = JSON.parse(fs.readFileSync(BUYERS_FILE, 'utf8'));
    data.forEach(u => BUYER_IDS.add(u));
  } catch (e) {}
}
function saveBuyers() {
  try {
    fs.writeFileSync(BUYERS_FILE, JSON.stringify([...BUYER_IDS], null, 2));
  } catch (e) { console.error('saveBuyers err', e); }
}
loadBuyers();

// ===== OAUTH POLLING STATE =====
const pendingAuths = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [state, data] of pendingAuths) {
    if (now - data.ts > 10 * 60 * 1000) pendingAuths.delete(state);
  }
}, 60 * 1000);

// ===== HELPERS =====
async function checkMemberRole(uid) {
  for (const { guild, role } of GUILD_ROLE_PAIRS) {
    try {
      const r = await fetch(
        `https://discord.com/api/v10/guilds/${guild}/members/${uid}`,
        { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } }
      );
      if (r.status === 429) {
        const retry = parseInt(r.headers.get('retry-after') || '1', 10);
        await new Promise(res => setTimeout(res, (retry + 1) * 1000));
        continue;
      }
      if (r.status === 404) continue;
      if (r.status === 403) continue;
      if (!r.ok) continue;
      const member = await r.json();
      if (Array.isArray(member.roles) && member.roles.includes(role)) return true;
    } catch (e) {
      console.error('checkMemberRole err', guild, e.message);
    }
  }
  return false;
}

// ===== ENDPOINTS =====

// Health
app.get('/', (_req, res) => res.type('text/plain').send('aurora backend ok'));

// Verify (both GET + POST, accepts ?u= ?uid= ?user_id=)
function verifyHandler(req, res) {
  const uid =
    req.query.u || req.query.uid || req.query.user_id ||
    (req.body && (req.body.u || req.body.uid || req.body.user_id));

  if (!uid) return res.status(400).type('text/plain').send('no uid');

  if (BUYER_IDS.has(String(uid))) {
    return res.type('text/plain').send('ok');
  }

  // Auto-enroll if has role
  checkMemberRole(uid).then(hasRole => {
    if (hasRole) {
      BUYER_IDS.add(String(uid));
      saveBuyers();
      return res.type('text/plain').send('ok');
    }
    return res.status(403).type('text/plain').send('no');
  }).catch(() => res.status(500).type('text/plain').send('err'));
}
app.get('/verify', verifyHandler);
app.post('/verify', verifyHandler);

// ===== DISCORD OAUTH =====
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
  if (!code || !state) return res.status(400).send('missing code or state');
  if (!pendingAuths.has(state)) return res.status(400).send('invalid state');

  try {
    const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.status(400).send('token exchange failed');

    const userRes = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const user = await userRes.json();

    const hasRole = await checkMemberRole(user.id);
    if (hasRole) {
      BUYER_IDS.add(String(user.id));
      saveBuyers();
    }

    pendingAuths.set(state, {
      ts: Date.now(),
      uid: user.id,
      username: user.username,
      avatar_url: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
        : '',
      authorized: hasRole,
    });

    res.send(`
      <html><body style="background:#1a0a2a;color:#d8b4fe;font-family:sans-serif;text-align:center;padding:40px">
        <h1>Aurora linked</h1>
        <p>${user.username} — ${hasRole ? '✓ authorized' : '✗ not a buyer'}</p>
        <p>You can close this window.</p>
      </body></html>
    `);
  } catch (e) {
    console.error('oauth callback err', e);
    res.status(500).send('err');
  }
});

app.get('/poll', (req, res) => {
  const state = req.query.state;
  if (!state) return res.status(400).json({ ok: false, err: 'no state' });
  const data = pendingAuths.get(state);
  if (!data) return res.json({ ok: false, pending: true });
  if (!data.uid) return res.json({ ok: false, pending: true });
  res.json({
    ok: true,
    uid: data.uid,
    username: data.username,
    avatar_url: data.avatar_url,
    authorized: data.authorized,
  });
});

// ===== DIAGNOSE =====
app.get('/diagnose', async (req, res) => {
  const uid = req.query.u || req.query.uid;
  if (!uid) return res.status(400).json({ err: 'no uid' });
  const results = [];
  for (const { guild, role } of GUILD_ROLE_PAIRS) {
    try {
      const r = await fetch(
        `https://discord.com/api/v10/guilds/${guild}/members/${uid}`,
        { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` } }
      );
      const body = r.ok ? await r.json() : null;
      results.push({
        guild, role,
        status: r.status,
        has_role: body && Array.isArray(body.roles) && body.roles.includes(role),
        roles: body ? body.roles : null,
      });
    } catch (e) {
      results.push({ guild, role, err: e.message });
    }
  }
  res.json({ uid, results, buyer: BUYER_IDS.has(String(uid)) });
});

// ===== ADMIN =====
function requireAdmin(req, res, next) {
  const token = req.query.token || req.headers['x-admin-token'];
  if (token !== ADMIN_TOKEN) return res.status(401).json({ ok: false, err: 'unauthorized' });
  next();
}

app.get('/admin/add', requireAdmin, (req, res) => {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ ok: false, err: 'no uid' });
  BUYER_IDS.add(String(uid));
  saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});

app.get('/admin/remove', requireAdmin, (req, res) => {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ ok: false, err: 'no uid' });
  BUYER_IDS.delete(String(uid));
  saveBuyers();
  res.json({ ok: true, size: BUYER_IDS.size });
});

app.get('/admin/list', requireAdmin, (_req, res) => {
  res.json({ ok: true, buyers: [...BUYER_IDS] });
});

app.listen(PORT, () => console.log('aurora backend on', PORT));

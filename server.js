// aurora-gate: Discord role verifier + OAuth2 identify flow.
// Endpoints:
//   GET  /                     → "aurora-gate alive"
//   GET  /verify?u=<id>         → "ok" | error text  (role check via bot)
//   GET  /auth-url?state=<X>    → returns Discord OAuth URL for user to open
//   GET  /oauth/callback?code=  → Discord redirect target, exchanges code, stores user_id
//   GET  /poll?state=<X>        → returns the user_id once callback fired, else 404

const express = require('express');
const crypto = require('crypto');
const app = express();

const BOT_TOKEN     = process.env.DISCORD_BOT_TOKEN;
// Multi-guild / multi-role. Comma-separated lists. Back-compat with single GUILD_ID / ROLE_ID.
const GUILDS = (process.env.GUILD_IDS || process.env.GUILD_ID || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const ROLES  = (process.env.ROLE_IDS  || process.env.ROLE_ID  || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const CLIENT_ID     = process.env.DISCORD_CLIENT_ID     || '';
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
// Hard allowlist — only user_ids in this list can enter, regardless of role.
// Separate from role check: even if someone gets the buyer role in your server
// (via automation, mistake, or manipulation), they can't enter unless YOU
// manually added them here after confirming payment. Comma-separated IDs.
const BUYERS_FILE_PATH = require('path').join(__dirname, 'buyers.json');
const fs = require('fs');
function loadBuyers() {
  const set = new Set(
    (process.env.BUYER_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
  );
  try {
    if (fs.existsSync(BUYERS_FILE_PATH)) {
      const arr = JSON.parse(fs.readFileSync(BUYERS_FILE_PATH, 'utf8'));
      for (const x of arr) if (x) set.add(String(x).trim());
    }
  } catch (_) {}
  return set;
}
let BUYERS = loadBuyers();
function saveBuyers() {
  try {
    const arr = Array.from(BUYERS).sort();
    fs.writeFileSync(BUYERS_FILE_PATH, JSON.stringify(arr, null, 2));
  } catch (e) { console.error('saveBuyers failed:', e.message); }
}
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// Public URL where Discord will redirect after authorize. Must EXACTLY match
// one of the Redirects configured in your Discord app's OAuth2 settings.
const REDIRECT_BASE = process.env.REDIRECT_BASE || '';   // e.g. https://foo.up.railway.app
const REDIRECT_URI  = REDIRECT_BASE ? (REDIRECT_BASE + '/oauth/callback') : '';

if (!BOT_TOKEN || GUILDS.length === 0 || ROLES.length === 0) {
  console.error('Missing env vars. Set DISCORD_BOT_TOKEN, GUILD_IDS (or GUILD_ID), ROLE_IDS (or ROLE_ID).');
  process.exit(1);
}

console.log(`aurora-gate watching ${GUILDS.length} guild(s), ${ROLES.length} role(s)`);

// in-memory state → {uid, username, avatar_url} map (TTL 10 min)
const pending = new Map();
function putPending(state, data) {
  pending.set(state, { ...data, at: Date.now() });
  setTimeout(() => pending.delete(state), 10 * 60 * 1000);
}
function avatarUrl(id, hash, discriminator) {
  if (hash) {
    const ext = hash.startsWith('a_') ? 'gif' : 'png';
    return `https://cdn.discordapp.com/avatars/${id}/${hash}.${ext}?size=128`;
  }
  // default avatar
  const idx = discriminator && discriminator !== '0' ? (parseInt(discriminator, 10) % 5) : Number((BigInt(id) >> 22n) % 6n);
  return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
}

app.get('/', (_req, res) => res.type('text/plain').send('aurora-gate alive'));

app.get('/verify', async (req, res) => {
  const uid = String(req.query.u || '').trim();
  if (!/^\d{15,22}$/.test(uid)) return res.status(400).type('text/plain').send('Invalid user id');

  // Check Discord: is user in any approved guild with any approved role?
  let seenInAnyGuild = false;
  let hasRole = false;
  let lastApiErr = null;
  for (const guildId of GUILDS) {
    try {
      const r = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${uid}`, {
        headers: { 'Authorization': `Bot ${BOT_TOKEN}` }
      });
      if (r.status === 404) continue;
      if (r.status === 429) { lastApiErr = 'rate limited'; continue; }
      if (!r.ok) { lastApiErr = 'guild ' + guildId + ': ' + r.status; continue; }
      seenInAnyGuild = true;
      const m = await r.json();
      if (!Array.isArray(m.roles)) continue;
      for (const role of m.roles) {
        if (ROLES.includes(role)) { hasRole = true; break; }
      }
      if (hasRole) break;
    } catch (e) {
      lastApiErr = (e.message || String(e));
    }
  }

  // Already on the paid list → still needs the role (lose role = lose access).
  if (BUYERS.has(uid)) {
    if (hasRole) return res.type('text/plain').send('ok');
    if (lastApiErr && !seenInAnyGuild) return res.status(502).type('text/plain').send('Upstream error: ' + lastApiErr);
    return res.status(403).type('text/plain').send("Your buyer role was removed. Contact support.");
  }

  // Not on the list yet. If they have the role, auto-enroll them on first
  // verify. (Only safe if your Discord server never auto-grants the buyer role
  // — otherwise anyone who joins gets added for free.)
  if (hasRole) {
    BUYERS.add(uid);
    saveBuyers();
    console.log('[auto-enroll] added ' + uid + ' on first verify (total: ' + BUYERS.size + ')');
    return res.type('text/plain').send('ok');
  }

  if (lastApiErr && !seenInAnyGuild) return res.status(502).type('text/plain').send('Upstream error: ' + lastApiErr);
  if (!seenInAnyGuild) return res.status(403).type('text/plain').send('You are not in the approved server.');
  return res.status(403).type('text/plain').send("You don't have the required role. Ask an admin.");
});

// Admin endpoints — require ADMIN_TOKEN. Use these to manage the buyer list.
function requireAdmin(req, res) {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) {
    res.status(401).type('text/plain').send('unauthorized');
    return false;
  }
  return true;
}

app.get('/admin/add', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const uid = String(req.query.u || '').trim();
  if (!/^\d{15,22}$/.test(uid)) return res.status(400).type('text/plain').send('invalid id');
  BUYERS.add(uid);
  saveBuyers();
  res.type('text/plain').send('added ' + uid + '  (total: ' + BUYERS.size + ')');
});

app.get('/admin/remove', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const uid = String(req.query.u || '').trim();
  if (!BUYERS.delete(uid)) return res.status(404).type('text/plain').send('not in list');
  saveBuyers();
  res.type('text/plain').send('removed ' + uid + '  (total: ' + BUYERS.size + ')');
});

app.get('/admin/list', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.type('application/json').send(JSON.stringify(Array.from(BUYERS).sort(), null, 2));
});

app.get('/admin/reload', (req, res) => {
  if (!requireAdmin(req, res)) return;
  BUYERS = loadBuyers();
  res.type('text/plain').send('reloaded: ' + BUYERS.size + ' buyers');
});

app.get('/auth-url', (req, res) => {
  if (!CLIENT_ID || !REDIRECT_URI) return res.status(500).type('text/plain').send('OAuth not configured: set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, REDIRECT_BASE');
  const state = String(req.query.state || '').trim() || crypto.randomBytes(12).toString('hex');
  const url = 'https://discord.com/oauth2/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: 'identify',
    state,
    prompt: 'consent'
  }).toString();
  res.type('application/json').send(JSON.stringify({ state, url }));
});

app.get('/oauth/callback', async (req, res) => {
  const code = String(req.query.code || '');
  const state = String(req.query.state || '');
  if (!code || !state) return res.status(400).type('text/plain').send('missing code/state');
  try {
    const tokRes = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI
      })
    });
    if (!tokRes.ok) {
      const body = await tokRes.text();
      return res.status(502).type('text/html').send(page('Authorization failed',
        'Discord token exchange failed: ' + escapeHtml(body.slice(0, 200))));
    }
    const tok = await tokRes.json();
    const meRes = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { 'Authorization': `Bearer ${tok.access_token}` }
    });
    if (!meRes.ok) return res.status(502).type('text/html').send(page('Authorization failed', 'Could not fetch Discord user.'));
    const me = await meRes.json();
    const data = {
      uid: me.id,
      username: me.global_name || me.username || '',
      avatar_url: avatarUrl(me.id, me.avatar, me.discriminator)
    };
    putPending(state, data);
    return res.type('text/html').send(page('Authorization complete',
      `Hi <b>${escapeHtml(data.username || 'friend')}</b>. You can close this tab and return to Aurora.`));
  } catch (e) {
    return res.status(502).type('text/html').send(page('Authorization failed', escapeHtml(String(e.message || e))));
  }
});

// Diagnostic — shows per-guild what the bot saw. Use to debug "wrongly rejected".
app.get('/diagnose', async (req, res) => {
  const uid = String(req.query.u || '').trim();
  if (!/^\d{15,22}$/.test(uid)) return res.status(400).type('text/plain').send('Invalid user id');
  const out = { user: uid, guilds: [] };
  for (const g of GUILDS) {
    const row = { guild: g };
    try {
      const r = await fetch(`https://discord.com/api/v10/guilds/${g}/members/${uid}`, {
        headers: { 'Authorization': `Bot ${BOT_TOKEN}` }
      });
      row.http = r.status;
      if (r.ok) {
        const m = await r.json();
        row.roles = m.roles || [];
        row.matched = (m.roles || []).filter(x => ROLES.includes(x));
        row.has_any_accepted_role = row.matched.length > 0;
      } else {
        row.body = (await r.text()).slice(0, 200);
      }
    } catch (e) { row.err = String(e.message || e); }
    out.guilds.push(row);
  }
  res.type('application/json').send(JSON.stringify(out, null, 2));
});

app.get('/poll', (req, res) => {
  const state = String(req.query.state || '').trim();
  const p = pending.get(state);
  if (!p) return res.status(404).type('text/plain').send('pending');
  pending.delete(state);
  return res.type('application/json').send(JSON.stringify({
    uid: p.uid, username: p.username, avatar_url: p.avatar_url
  }));
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)} · aurora-gate</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html,body{margin:0;background:#07060e;color:#e8e6f5;font-family:system-ui,-apple-system,sans-serif;height:100%}
.wrap{display:flex;align-items:center;justify-content:center;min-height:100%;padding:24px}
.card{background:#11101c;border:1px solid #1e1d36;border-radius:16px;padding:32px;max-width:420px;text-align:center}
h1{color:#6066ff;font-size:22px;margin:0 0 10px}
p{color:#8c8aa8;line-height:1.5;margin:0}
b{color:#e8e6f5}
</style></head><body><div class="wrap"><div class="card">
<h1>${escapeHtml(title)}</h1><p>${body}</p></div></div></body></html>`;
}

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log('aurora-gate listening on', PORT));

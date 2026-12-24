// Aurora Modding backend — Discord OAuth gate + buyer allowlist + auto-update.
// Deploy on Railway. All runtime config via env vars (see .env.example).

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

// ============================================================================
// ENV CONFIG
// ============================================================================
const PORT             = process.env.PORT || 3000;
const CLIENT_ID        = process.env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET    = process.env.DISCORD_CLIENT_SECRET || '';
const BOT_TOKEN        = process.env.DISCORD_BOT_TOKEN || '';
const REDIRECT_BASE    = process.env.REDIRECT_BASE || '';
const GUILD_IDS        = (process.env.GUILD_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const ROLE_IDS         = (process.env.ROLE_IDS  || '').split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_TOKEN      = process.env.ADMIN_TOKEN || '';

// buyer list = env var + buyers.json file, merged
const BUYERS_FILE      = path.join(__dirname, 'buyers.json');
let BUYERS = new Set();

function loadBuyers() {
    BUYERS = new Set();
    const envList = (process.env.BUYER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
    envList.forEach(id => BUYERS.add(id));
    try {
        if (fs.existsSync(BUYERS_FILE)) {
            const arr = JSON.parse(fs.readFileSync(BUYERS_FILE, 'utf8'));
            if (Array.isArray(arr)) arr.forEach(id => BUYERS.add(String(id)));
        }
    } catch (e) { console.error('[buyers] load failed:', e.message); }
    console.log(`[buyers] loaded ${BUYERS.size} ids`);
}
function saveBuyers() {
    try { fs.writeFileSync(BUYERS_FILE, JSON.stringify([...BUYERS], null, 2)); }
    catch (e) { console.error('[buyers] save failed:', e.message); }
}
loadBuyers();

// ============================================================================
// AUTO-UPDATE MANIFEST — edit this block on every release
// ============================================================================
const UPDATE_MANIFEST = {
    version_code: 1,                                                        // integer, bump each release
    version_name: "1.0.0",                                                  // shown to user
    url: (REDIRECT_BASE || 'https://web-production-40609698.up.railway.app') + '/download',
    sha256: "3cac8950d26cd6f4b37aacec6c87145d0d4a9a102ac9a8051ce7e91b5bb8b663",
    critical: false,                                                        // true = user cannot dismiss
    notes: "Initial release."
};

app.get('/version', (req, res) => {
    res.json(UPDATE_MANIFEST);
});

app.get('/download', (req, res) => {
    const apkPath = path.join(__dirname, 'public', 'AuroraModding.apk');
    if (!fs.existsSync(apkPath)) return res.status(404).send('APK not available');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="AuroraModding.apk"');
    res.sendFile(apkPath);
});

// ============================================================================
// DISCORD OAUTH — /auth-url + /oauth/callback + /poll
// ============================================================================
const PENDING = new Map();  // state -> { ts, uid, username, avatar_url }
const PENDING_TTL_MS = 5 * 60 * 1000;

function cleanPending() {
    const now = Date.now();
    for (const [k, v] of PENDING) if (now - v.ts > PENDING_TTL_MS) PENDING.delete(k);
}
setInterval(cleanPending, 60_000);

app.get('/auth-url', (req, res) => {
    if (!CLIENT_ID || !REDIRECT_BASE) {
        return res.status(500).json({ error: 'OAuth not configured' });
    }
    const state = req.query.state || Math.random().toString(36).slice(2) + Date.now().toString(36);
    const redirect = encodeURIComponent(REDIRECT_BASE + '/oauth/callback');
    const scope = encodeURIComponent('identify');
    const url =
        `https://discord.com/api/oauth2/authorize` +
        `?client_id=${CLIENT_ID}` +
        `&redirect_uri=${redirect}` +
        `&response_type=code` +
        `&scope=${scope}` +
        `&state=${encodeURIComponent(state)}`;
    res.json({ url, state });
});

app.get('/oauth/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`<h2>Discord: ${error}</h2>`);
    if (!code || !state) return res.status(400).send('<h2>Missing code/state</h2>');
    try {
        // exchange code -> token
        const tokenRes = await (await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: CLIENT_SECRET,
                grant_type: 'authorization_code',
                code: String(code),
                redirect_uri: REDIRECT_BASE + '/oauth/callback'
            })
        })).json();
        if (!tokenRes.access_token) throw new Error('Token exchange failed: ' + JSON.stringify(tokenRes));

        // fetch user
        const user = await (await fetch('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenRes.access_token}` }
        })).json();
        if (!user.id) throw new Error('User lookup failed');

        const avatarUrl = user.avatar
            ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`
            : `https://cdn.discordapp.com/embed/avatars/${(Number(user.discriminator || 0) || 0) % 5}.png`;

        PENDING.set(String(state), {
            ts: Date.now(),
            uid: user.id,
            username: user.global_name || user.username,
            avatar_url: avatarUrl
        });

        res.send(`
            <!doctype html><meta charset="utf-8">
            <title>Aurora linked</title>
            <style>
              body { background:#0E0A1A; color:#C9A6FF; font-family:system-ui; text-align:center; padding-top:120px; }
              h1 { font-weight:800; }
              p { color:#8A7AA8; }
            </style>
            <h1>✓ Linked</h1>
            <p>You can close this page and return to Aurora.</p>
        `);
    } catch (e) {
        console.error('[oauth]', e);
        res.status(500).send('<h2>OAuth error. Try again.</h2>');
    }
});

app.get('/poll', (req, res) => {
    const state = String(req.query.state || '');
    if (!state) return res.status(400).json({ error: 'missing state' });
    const row = PENDING.get(state);
    if (!row) return res.json({ pending: true });
    PENDING.delete(state);
    res.json({ uid: row.uid, username: row.username, avatar_url: row.avatar_url });
});

// ============================================================================
// VERIFY — buyer + role gate (accepts GET or POST; uid from query or body)
// ============================================================================
async function verifyHandler(req, res) {
    // Aurora sends ?u=<uid>; also accept uid= and user_id= for flexibility
    const uid = String(
        req.query?.u ||
        req.query?.uid ||
        req.query?.user_id ||
        req.body?.uid ||
        req.body?.u ||
        req.body?.user_id ||
        ''
    ).trim();
    if (!/^\d{5,25}$/.test(uid)) return res.status(400).json({ ok: false, reason: 'Invalid uid' });

    // gate 1: buyer allowlist
    if (!BUYERS.has(uid)) {
        return res.json({ ok: false, reason: 'Not a buyer. Purchase in Discord.' });
    }

    // gate 2: has required role in at least one guild
    if (!BOT_TOKEN || GUILD_IDS.length === 0 || ROLE_IDS.length === 0) {
        // no role check configured, but buyer passed
        return res.json({ ok: true, auto_enrolled: false });
    }

    let hasRole = false;
    for (const gid of GUILD_IDS) {
        try {
            const r = await (await fetch(
                `https://discord.com/api/guilds/${gid}/members/${uid}`,
                { headers: { Authorization: `Bot ${BOT_TOKEN}` } }
            )).json();
            if (r && Array.isArray(r.roles)) {
                if (r.roles.some(rid => ROLE_IDS.includes(String(rid)))) {
                    hasRole = true;
                    break;
                }
            }
        } catch (e) { /* skip this guild */ }
    }

    if (!hasRole) {
        return res.json({ ok: false, reason: 'Missing required Discord role.' });
    }

    res.json({ ok: true, auto_enrolled: false });
}

app.get('/verify',  verifyHandler);
app.post('/verify', verifyHandler);

// ============================================================================
// DIAGNOSE — per-guild debug
// ============================================================================
app.get('/diagnose', async (req, res) => {
    const uid = String(req.query.uid || '');
    if (!uid) return res.status(400).json({ error: 'missing uid' });
    const results = { uid, buyer: BUYERS.has(uid), guilds: [] };
    for (const gid of GUILD_IDS) {
        try {
            const r = await (await fetch(
                `https://discord.com/api/guilds/${gid}/members/${uid}`,
                { headers: { Authorization: `Bot ${BOT_TOKEN}` } }
            )).json();
            results.guilds.push({ gid, member: !!r?.user, roles: r?.roles || [], has_required: Array.isArray(r?.roles) && r.roles.some(rid => ROLE_IDS.includes(String(rid))) });
        } catch (e) {
            results.guilds.push({ gid, error: String(e.message || e) });
        }
    }
    res.json(results);
});

// ============================================================================
// ADMIN — buyer management (requires ADMIN_TOKEN)
// ============================================================================
function adminOk(req) {
    const t = req.headers['x-admin-token'] || req.query.token || '';
    return ADMIN_TOKEN && t === ADMIN_TOKEN;
}

app.post('/admin/add', (req, res) => {
    if (!adminOk(req)) return res.status(401).json({ error: 'unauthorized' });
    const uid = String(req.body?.uid || req.query.uid || '').trim();
    if (!/^\d{5,25}$/.test(uid)) return res.status(400).json({ error: 'bad uid' });
    BUYERS.add(uid); saveBuyers();
    res.json({ ok: true, size: BUYERS.size });
});

app.post('/admin/remove', (req, res) => {
    if (!adminOk(req)) return res.status(401).json({ error: 'unauthorized' });
    const uid = String(req.body?.uid || req.query.uid || '').trim();
    BUYERS.delete(uid); saveBuyers();
    res.json({ ok: true, size: BUYERS.size });
});

app.get('/admin/list', (req, res) => {
    if (!adminOk(req)) return res.status(401).json({ error: 'unauthorized' });
    res.json({ count: BUYERS.size, ids: [...BUYERS] });
});

app.post('/admin/reload', (req, res) => {
    if (!adminOk(req)) return res.status(401).json({ error: 'unauthorized' });
    loadBuyers();
    res.json({ ok: true, size: BUYERS.size });
});

// ============================================================================
// HEALTH
// ============================================================================
app.get('/', (req, res) => {
    res.json({
        service: 'aurora-backend',
        version: UPDATE_MANIFEST.version_name,
        buyers: BUYERS.size,
        guilds: GUILD_IDS.length,
        roles: ROLE_IDS.length
    });
});

app.listen(PORT, () => console.log(`[aurora] listening on :${PORT}`));

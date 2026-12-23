// Aurora Discord role gate — minimal Express server.
// Deploy on Render.com (free tier), Railway, Fly.io, or anywhere Node runs.
//
// ENV VARS required (set in hosting dashboard):
//   DISCORD_BOT_TOKEN   — bot token from discord.com/developers → your app → Bot → Reset Token
//   GUILD_ID            — your Discord server ID (enable Dev Mode, right-click server → Copy Server ID)
//   ROLE_ID             — the role ID that grants access (right-click role in Server Settings → Copy Role ID)
//
// Endpoint:
//   GET /verify?u=<discord_user_id>
//     → "ok"                               (user has the role)
//     → "You don't have the required role" (user is in guild but no role)
//     → "You are not in the server"        (user not in guild)
//     → "Invalid user id"                  (not numeric)

const express = require('express');
const app = express();

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID  = process.env.GUILD_ID;
const ROLE_ID   = process.env.ROLE_ID;

if (!BOT_TOKEN || !GUILD_ID || !ROLE_ID) {
  console.error('Missing env vars. Set DISCORD_BOT_TOKEN, GUILD_ID, ROLE_ID.');
  process.exit(1);
}

app.get('/', (req, res) => res.type('text').send('aurora-gate alive'));

app.get('/verify', async (req, res) => {
  res.type('text');
  const uid = String(req.query.u || '').trim();
  if (!/^\d{15,22}$/.test(uid)) {
    return res.status(400).send('Invalid user id');
  }
  try {
    const r = await fetch(`https://discord.com/api/v10/guilds/${GUILD_ID}/members/${uid}`, {
      headers: { 'Authorization': `Bot ${BOT_TOKEN}` }
    });
    if (r.status === 404) return res.status(403).send('You are not in the server. Join first.');
    if (!r.ok) return res.status(502).send(`Discord API error: ${r.status}`);
    const member = await r.json();
    if (Array.isArray(member.roles) && member.roles.includes(ROLE_ID)) {
      return res.send('ok');
    }
    return res.status(403).send("You don't have the required role. Ask an admin.");
  } catch (e) {
    return res.status(502).send('Upstream error: ' + (e.message || 'unknown'));
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`aurora-gate listening on ${PORT}`));

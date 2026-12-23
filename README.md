# aurora-gate

Discord role verifier for the Aurora mod launcher. Returns `ok` if a given
Discord user ID has a specific role in a specific guild, otherwise returns
a plain-text error message. No OAuth, no sessions — pure stateless check.

## Endpoint

```
GET /verify?u=<discord_user_id>
```

Responses (plain text):
- `ok` — user is in guild with required role (200)
- `You are not in the server. Join first.` (403)
- `You don't have the required role. Ask an admin.` (403)
- `Invalid user id` (400)
- `Discord API error: <code>` (502)
- `Server unreachable.` / `Upstream error: ...` (502)

Health check: `GET /` → `aurora-gate alive`

## Environment variables

| name | what |
|---|---|
| `DISCORD_BOT_TOKEN` | Bot token. Dev portal → Bot → Reset Token |
| `GUILD_ID`          | Server ID. Right-click server → Copy Server ID (Dev Mode on) |
| `ROLE_ID`           | Role ID. Server Settings → Roles → right-click role → Copy Role ID |
| `PORT`              | Auto-set by Railway. Leave unset locally for 10000 |

Bot must have **Server Members Intent** enabled in the dev portal AND be
a member of the guild.

## Deploy on Railway

1. Push this folder to a GitHub repo (private is fine)
2. https://railway.app → **New Project** → **Deploy from GitHub repo** → pick repo
3. Railway auto-detects Node.js (nixpacks builder)
4. Service → **Variables** tab → add the three vars above
5. Service → **Settings** → **Networking** → **Generate Domain** to get a public URL
6. Copy the URL (looks like `aurora-gate-production-abcd.up.railway.app`)
7. Test:

```bash
curl https://<your-url>/
curl "https://<your-url>/verify?u=YOUR_DISCORD_ID"
```

## Point the Aurora APK at the URL

The APK bakes in a base URL inside `DiscordGate.smali`. If your Railway URL
differs, send the new URL to the person who built the APK — they rebuild
it in one line change. OR use a custom domain and point its CNAME at
Railway so the APK's URL still matches.

## Local dev

```
npm install
DISCORD_BOT_TOKEN=... GUILD_ID=... ROLE_ID=... npm start
# then
curl http://localhost:10000/verify?u=YOUR_ID
```

## Files

- `server.js`      — Express handler, 60 lines
- `package.json`   — only express as dep
- `railway.json`   — explicit Railway build config
- `Procfile`       — fallback for any Heroku-style hosts
- `.gitignore`     — don't commit node_modules or .env

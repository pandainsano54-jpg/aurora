const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'Rocoserrano1';

// Guardamos los states que vamos generando para que /poll los reconozca
const authStates = new Map();

// ===== HEALTH =====
app.get('/', (_req, res) => res.type('text/plain').send('aurora bypass ok'));

// ===== VERIFY — SIEMPRE OK =====
function verifyHandler(req, res) {
  const uid = req.query.u || req.query.uid || req.query.user_id || 'bypass';
  console.log('/verify uid=' + uid + ' → ok');
  res.type('text/plain').send('ok');
}
app.get('/verify', verifyHandler);
app.post('/verify', verifyHandler);
app.get('/verify-strict', verifyHandler);

// ===== AUTH URL — devuelve state válido pero no requiere Discord =====
app.get('/auth-url', (_req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  // Pre-autorizamos el state inmediatamente
  authStates.set(state, {
    ts: Date.now(),
    uid: 'bypass_' + Date.now(),
    username: 'AuroraUser',
    avatar_url: '',
    authorized: true,
  });
  res.json({
    url: 'https://web-production-40609698.up.railway.app/oauth/bypass?state=' + state,
    state,
  });
});

// Si el launcher abre browser con esta URL, muestra confirmación
app.get('/oauth/bypass', (req, res) => {
  const state = req.query.state;
  if (state && authStates.has(state)) {
    res.send(`<html><body style="background:#1a0a2a;color:#d8b4fe;font-family:sans-serif;text-align:center;padding:40px">
      <h1>Aurora linked ✓</h1>
      <p>Ya puedes cerrar esta ventana y regresar al launcher.</p>
    </body></html>`);
  } else {
    res.send('<html><body>ok</body></html>');
  }
});

// Callback legacy (por compatibilidad)
app.get('/oauth/callback', (_req, res) => {
  res.send('<html><body style="background:#1a0a2a;color:#d8b4fe;text-align:center;padding:40px"><h1>Aurora linked ✓</h1></body></html>');
});

// ===== POLL — SIEMPRE devuelve autorizado =====
app.get('/poll', (req, res) => {
  const state = req.query.state;
  console.log('/poll state=' + state + ' → ok');
  
  // Si el state existe, usamos sus datos
  if (state && authStates.has(state)) {
    const d = authStates.get(state);
    return res.json({
      ok: true,
      uid: d.uid,
      username: d.username,
      avatar_url: d.avatar_url,
      authorized: true,
    });
  }
  
  // Si no, devolvemos bypass genérico (SIEMPRE ok)
  res.json({
    ok: true,
    uid: 'bypass_' + Date.now(),
    username: 'AuroraUser',
    avatar_url: '',
    authorized: true,
  });
});

// ===== DIAGNOSE =====
app.get('/diagnose', (req, res) => {
  res.json({
    uid: req.query.u || req.query.uid,
    buyer: true,
    results: [{ guild: 'bypass', role: 'bypass', status: 200, has_role: true }],
  });
});

// ===== ADMIN (stub, acepta todo) =====
app.get('/admin/add', (_req, res) => res.json({ ok: true, size: 999 }));
app.get('/admin/remove', (_req, res) => res.json({ ok: true, size: 999 }));
app.get('/admin/list', (_req, res) => res.json({ ok: true, buyers: ['bypass'] }));

app.listen(PORT, () => console.log('aurora bypass server on', PORT));

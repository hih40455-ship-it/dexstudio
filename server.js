// DexStudio server (Node 18+, sem dependências externas)
// Serve o app em "/" e as rotas de API que o app usa quando está hospedado aqui.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const CLIENT_ID = process.env.ROBLOX_CLIENT_ID;
const CLIENT_SECRET = process.env.ROBLOX_CLIENT_SECRET;
const API_KEY = process.env.ROBLOX_API_KEY; // só para a busca na Creator Store

const sessions = new Map(); // sessão em memória (reinicia ao reiniciar o servidor)
const pending = new Map();  // state -> code_verifier (PKCE)

const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
const session = (req) => sessions.get(cookies(req).dex_sid) || null;

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// Busca uma miniatura na API de thumbnails do Roblox e devolve a imagem.
async function thumb(res, url) {
  const r = await fetch(url);
  const j = await r.json();
  const img = j.data && j.data[0] && j.data[0].imageUrl;
  if (!img) { res.writeHead(404); return res.end(); }
  const ir = await fetch(img);
  res.writeHead(200, {
    'Content-Type': ir.headers.get('content-type') || 'image/png',
    'Cache-Control': 'private, max-age=300',
  });
  res.end(Buffer.from(await ir.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, BASE);
    const p = u.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    // ---- Login com Roblox (OAuth 2.0 + PKCE) ----
    if (p === '/auth/roblox') {
      if (!CLIENT_ID) return json(res, 500, { error: 'ROBLOX_CLIENT_ID não configurado' });
      const state = b64u(crypto.randomBytes(16));
      const verifier = b64u(crypto.randomBytes(32));
      const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
      pending.set(state, verifier);
      setTimeout(() => pending.delete(state), 10 * 60 * 1000);
      const a = new URL('https://apis.roblox.com/oauth/v1/authorize');
      a.search = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: BASE + '/auth/callback',
        scope: 'openid profile',
        response_type: 'code',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      res.writeHead(302, { Location: a.toString() });
      return res.end();
    }

    if (p === '/auth/callback') {
      const code = u.searchParams.get('code');
      const state = u.searchParams.get('state');
      const verifier = pending.get(state);
      if (!code || !verifier) { res.writeHead(400); return res.end('Login inválido ou expirado.'); }
      pending.delete(state);
      const tr = await fetch('https://apis.roblox.com/oauth/v1/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          redirect_uri: BASE + '/auth/callback',
          code_verifier: verifier,
        }),
      });
      const tk = await tr.json();
      if (!tk.access_token) { res.writeHead(400); return res.end('Falha no login com o Roblox.'); }
      const ur = await fetch('https://apis.roblox.com/oauth/v1/userinfo', {
        headers: { Authorization: 'Bearer ' + tk.access_token },
      });
      const info = await ur.json();
      const sid = b64u(crypto.randomBytes(24));
      sessions.set(sid, {
        id: info.sub,
        name: info.nickname || info.preferred_username || info.name || 'Jogador',
      });
      res.writeHead(302, {
        'Set-Cookie': 'dex_sid=' + sid + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000' +
          (BASE.startsWith('https') ? '; Secure' : ''),
        Location: '/',
      });
      return res.end();
    }

    if (p === '/auth/logout') {
      sessions.delete(cookies(req).dex_sid);
      res.writeHead(302, { 'Set-Cookie': 'dex_sid=; Path=/; Max-Age=0', Location: '/' });
      return res.end();
    }

    if (p === '/api/me') {
      const s = session(req);
      return json(res, 200, s ? { id: s.id, name: s.name } : { anon: true });
    }

    // ---- Avatar da conta conectada: /api/avatar/full | bust | headshot ----
    if (p.startsWith('/api/avatar/')) {
      const s = session(req);
      if (!s) { res.writeHead(401); return res.end(); }
      const ep = { full: 'avatar', bust: 'avatar-bust', headshot: 'avatar-headshot' }[p.split('/')[3]];
      if (!ep) { res.writeHead(404); return res.end(); }
      return await thumb(res,
        `https://thumbnails.roblox.com/v1/users/${ep}?userIds=${encodeURIComponent(s.id)}&size=420x420&format=Png`);
    }

    // ---- Miniatura de um item da Creator Store ----
    if (p.startsWith('/api/thumb/')) {
      const id = p.split('/')[3] || '';
      if (!/^\d+$/.test(id)) { res.writeHead(400); return res.end(); }
      return await thumb(res,
        `https://thumbnails.roblox.com/v1/assets?assetIds=${id}&size=150x150&format=Png`);
    }

    // ---- Busca na Creator Store (CONFIRMAR endpoint e permissões na documentação) ----
    if (p === '/api/toolbox') {
      if (!API_KEY) return json(res, 500, { error: 'ROBLOX_API_KEY não configurada' });
      const q = u.searchParams.get('q') || '';
      const r = await fetch('https://apis.roblox.com/toolbox-service/v2/assets:search?' + new URLSearchParams({
        searchCategoryType: 'Model',
        query: q,
        maxPageSize: '20',
      }), { headers: { 'x-api-key': API_KEY } });
      return json(res, r.status, await r.json());
    }

    // ---- O app ----
    if (p === '/' || p === '/index.html') {
      const f = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')].find((x) => fs.existsSync(x));
      if (!f) { res.writeHead(404); return res.end('index.html não encontrado'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(f));
    }

    res.writeHead(404);
    res.end('Não encontrado');
  } catch (e) {
    console.error(e);
    json(res, 500, { error: 'erro interno' });
  }
});

server.listen(PORT, () => console.log('DexStudio rodando em ' + BASE));

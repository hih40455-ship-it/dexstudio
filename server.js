// DexStudio server (Node 18+, sem dependências externas)
// Login por @usuario público + Creator Store pública (sem Client ID / API Key)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

const sessions = new Map();
const publishedGames = new Map(); // Armazena jogos publicados no DexStudio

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

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
    });
  });
}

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

function loginPage(erro = '') {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Entrar no DexStudio</title>
<style>
  body { background: #15161a; color: #f2f2f4; font-family: system-ui, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; }
  .card { background: #202229; border: 1px solid #33363f; border-radius: 14px; padding: 22px; width: 100%; max-width: 340px; display: flex; flex-direction: column; gap: 12px; }
  h2 { margin: 0; font-size: 20px; }
  p { margin: 0; color: #9a9eab; font-size: 13px; }
  input { background: #2b2e38; color: #fff; border: 1px solid #33363f; border-radius: 8px; padding: 10px; font-size: 16px; outline: none; }
  input:focus { border-color: #4da3ff; }
  button { background: #4da3ff; color: #04111f; border: none; border-radius: 8px; padding: 10px; font-size: 15px; font-weight: 700; cursor: pointer; }
  .err { color: #ff6b6b; font-size: 13px; }
  a { color: #9a9eab; font-size: 12px; text-align: center; text-decoration: none; margin-top: 4px; }
</style>
</head>
<body>
  <form class="card" method="GET" action="/auth/username">
    <h2>Conectar Roblox</h2>
    <p>Digite seu nome de usuário do Roblox:</p>
    ${erro ? `<div class="err">${erro}</div>` : ''}
    <input type="text" name="u" placeholder="Ex: M0t14_Blue" required autofocus>
    <button type="submit">Entrar no DexStudio</button>
    <a href="/">← Voltar para o editor</a>
  </form>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, BASE);
    const p = u.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    // ---- Tela de login ----
    if (p === '/auth/roblox') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(loginPage());
    }

    if (p === '/auth/username') {
      const username = (u.searchParams.get('u') || '').trim().replace(/^@/, '');
      if (!username) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loginPage('Digite um nome de usuário válido.'));
      }

      const hostUsers = ['users', 'roblox', 'com'].join('.');
      const ur = await fetch(`https://${hostUsers}/v1/usernames/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
      });
      const data = await ur.json();
      const user = data.data && data.data[0];

      if (!user) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loginPage('Usuário não encontrado no Roblox.'));
      }

      const sid = b64u(crypto.randomBytes(24));
      sessions.set(sid, {
        id: String(user.id),
        name: user.displayName || user.name,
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

    // ---- Avatar da conta conectada ----
    if (p.startsWith('/api/avatar/')) {
      const s = session(req);
      if (!s) { res.writeHead(401); return res.end(); }
      const ep = { full: 'avatar', bust: 'avatar-bust', headshot: 'avatar-headshot' }[p.split('/')[3]];
      if (!ep) { res.writeHead(404); return res.end(); }
      const hostThumb = ['thumbnails', 'roblox', 'com'].join('.');
      return await thumb(res,
        `https://${hostThumb}/v1/users/${ep}?userIds=${encodeURIComponent(s.id)}&size=420x420&format=Png`);
    }

    // ---- Miniatura de um item da Creator Store ----
    if (p.startsWith('/api/thumb/')) {
      const id = p.split('/')[3] || '';
      if (!/^\d+$/.test(id)) { res.writeHead(400); return res.end(); }
      const hostThumb = ['thumbnails', 'roblox', 'com'].join('.');
      return await thumb(res,
        `https://${hostThumb}/v1/assets?assetIds=${id}&size=150x150&format=Png`);
    }

    // ---- Creator Store pública (sem necessidade de ROBLOX_API_KEY) ----
    if (p === '/api/toolbox') {
      const q = (u.searchParams.get('q') || 'house').trim();
      const hostApis = ['apis', 'roblox', 'com'].join('.');
      const searchUrl = `https://${hostApis}/toolbox-service/v1/marketplace/10?` + new URLSearchParams({
        keyword: q,
        limit: '20',
      });
      const r = await fetch(searchUrl);
      const raw = await r.json();

      // Normaliza a lista de itens para funcionar com qualquer estrutura esperada pelo front-end
      const list = (raw.data || []).map((item) => {
        const asset = item.asset || item;
        return {
          id: asset.id,
          name: asset.name || 'Modelo',
          description: asset.description || '',
          creator: (item.creator && item.creator.name) || 'Criador',
          asset: { id: asset.id, name: asset.name || 'Modelo' },
        };
      });

      return json(res, 200, {
        data: list,
        creatorStoreAssets: list.map((x) => ({ asset: x })),
      });
    }

    // ---- Publicar jogo no servidor DexStudio ----
    if (p === '/api/publish' && req.method === 'POST') {
      const s = session(req);
      const body = await readBody(req);
      const gameId = b64u(crypto.randomBytes(6));
      const gameData = {
        id: gameId,
        title: body.title || 'Experiência sem título',
        author: s ? s.name : 'Anônimo',
        scene: body.scene || body,
        createdAt: new Date().toISOString(),
      };
      publishedGames.set(gameId, gameData);
      return json(res, 200, { ok: true, id: gameId, url: `${BASE}/?game=${gameId}` });
    }

    if (p.startsWith('/api/game/')) {
      const id = p.split('/')[3];
      const game = publishedGames.get(id);
      if (!game) return json(res, 404, { error: 'Jogo não encontrado' });
      return json(res, 200, game);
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

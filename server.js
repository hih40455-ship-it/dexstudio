// DexStudio server (Node 18+, sem dependências externas)
// Funciona SEM registrar app no Roblox: entra por nome de usuário público (só avatar) e busca na Creator Store
// por um endereço NÃO oficial. Se ROBLOX_CLIENT_ID/SECRET forem configurados, usa o login oficial (OAuth).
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

// Jogos publicados (arquivos .json). No plano grátis do Render o disco é apagado
// quando o serviço reinicia; para guardar de verdade, use um disco persistente
// (variável GAMES_DIR) ou um banco de dados.
const GAMES_DIR = process.env.GAMES_DIR || path.join(__dirname, 'games');
fs.mkdirSync(GAMES_DIR, { recursive: true });
const hits = new Map();
function limited(ip, key, max) {
  const now = Date.now();
  const k = key + ':' + ip;
  const a = (hits.get(k) || []).filter((t) => now - t < 3600 * 1000);
  if (a.length >= max) { hits.set(k, a); return true; }
  a.push(now); hits.set(k, a); return false;
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function readBody(req, max) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > max) { no(new Error('grande')); req.destroy(); return; } c.push(d); });
    req.on('end', () => ok(Buffer.concat(c).toString('utf8')));
    req.on('error', no);
  });
}
const cookieHeader = (sid) => 'dex_sid=' + sid + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000' + (BASE.startsWith('https') ? '; Secure' : '');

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

async function lookupUser(name) {
  const r = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }),
  });
  const j = await r.json();
  return (j.data && j.data[0]) || null;
}
function guestSession(d) {
  const sid = b64u(crypto.randomBytes(24));
  sessions.set(sid, { id: String(d.id), name: d.displayName || d.name, guest: true });
  return sid;
}
function loginPage(erro) {
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Conectar ao DexStudio</title>
<style>
body{background:#15161a;color:#f2f2f4;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
.card{background:#202229;border:1px solid #33363f;border-radius:14px;padding:22px;width:100%;max-width:340px;display:flex;flex-direction:column;gap:12px}
h2{margin:0;font-size:20px}p{margin:0;color:#9a9eab;font-size:13px}
input{background:#2b2e38;color:#fff;border:1px solid #33363f;border-radius:8px;padding:10px;font-size:16px;outline:none}
button{background:#4da3ff;color:#04111f;border:none;border-radius:8px;padding:10px;font-size:15px;font-weight:700;cursor:pointer}
.err{color:#ff6b6b;font-size:13px}a{color:#9a9eab;font-size:12px;text-align:center;text-decoration:none}
</style></head><body>
<form class="card" method="GET" action="/auth/username">
<h2>Conectar Roblox</h2>
<p>Digite o seu nome de usuário. Isso só busca o perfil público (nome e avatar). Não é um login e nunca pede senha: não digite senha nem cookie aqui.</p>
${erro ? '<div class="err">' + erro + '</div>' : ''}
<input type="text" name="u" placeholder="Nome de usuário" maxlength="20" required autofocus>
<button type="submit">Continuar</button>
<a href="/">Voltar para o editor</a>
</form></body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, BASE);
    const p = u.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    // ---- Login com Roblox (OAuth 2.0 + PKCE) ----
    if (p === '/auth/roblox') {
      if (!CLIENT_ID) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(loginPage('')); }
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
      return json(res, 200, s ? { id: s.id, name: s.name, guest: !!s.guest } : { anon: true });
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

    // ---- Busca na Creator Store (endereço NÃO oficial, sem chave; pode mudar a qualquer momento) ----
    if (p === '/api/toolbox') {
      if (limited(clientIp(req), 'toolbox', 120)) return json(res, 429, { error: 'muitas buscas, tente mais tarde' });
      const q = (u.searchParams.get('q') || '').trim().slice(0, 60) || 'house';
      const r = await fetch('https://apis.roblox.com/toolbox-service/v1/marketplace/10?' + new URLSearchParams({ keyword: q, limit: '20' }));
      const raw = await r.json();
      const ids = (raw.data || []).map((x) => String(x.id || (x.asset && x.asset.id))).filter((x) => /^\d+$/.test(x)).slice(0, 20);
      const det = {};
      try {
        if (ids.length) {
          const dr = await fetch('https://apis.roblox.com/toolbox-service/v1/items/details?assetIds=' + ids.join(','));
          const dj = await dr.json();
          (dj.data || []).forEach((d) => { const a = d.asset || d; det[String(a.id)] = { name: a.name, creator: d.creator && d.creator.name }; });
        }
      } catch (e) { /* sem detalhes: mostra só o número */ }
      const list = ids.map((id) => ({ id, name: (det[id] && det[id].name) || 'Modelo ' + id, creator: (det[id] && det[id].creator) || '' }));
      return json(res, 200, { data: list, creatorStoreAssets: list.map((x) => ({ asset: x })) });
    }

    // ---- Perfil público por nome de usuário (sem login, só nome e avatar) ----
    if (p === '/api/lookup' || p === '/auth/username') {
      const isPage = p === '/auth/username';
      const fail = (code, msg) => {
        if (!isPage) return json(res, code, { error: msg });
        res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loginPage(msg));
      };
      if (limited(clientIp(req), 'lookup', 60)) return fail(429, 'Muitas buscas. Tente mais tarde.');
      const name = (u.searchParams.get(isPage ? 'u' : 'name') || '').trim().replace(/^@/, '');
      if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return fail(400, 'Nome de usuário inválido (3 a 20 letras, números ou _).');
      const d = await lookupUser(name);
      if (!d) return fail(404, 'Usuário não encontrado no Roblox.');
      const sid = guestSession(d);
      const shown = d.displayName || d.name;
      if (isPage) {
        res.writeHead(302, { 'Set-Cookie': cookieHeader(sid), Location: '/' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookieHeader(sid) });
      return res.end(JSON.stringify({ id: String(d.id), name: shown, guest: true }));
    }

    // ---- Modelo 3D de um item da Creator Store (usa a visualização 3D do próprio Roblox) ----
    if (p.startsWith('/api/model3d/')) {
      const id = p.split('/')[3] || '';
      if (!/^\d+$/.test(id)) { res.writeHead(400); return res.end(); }
      if (limited(clientIp(req), 'model3d', 120)) return json(res, 429, { error: 'muitas buscas' });
      const r = await fetch(`https://thumbnails.roblox.com/v1/assets-thumbnail-3d?assetId=${id}`);
      const j = await r.json();
      if (j.state === 'Pending' || j.state === 'InReview') return json(res, 202, { state: j.state });
      let host = '';
      try { host = new URL(j.imageUrl).hostname; } catch (e) { /* sem url */ }
      if (!host.endsWith('.rbxcdn.com')) return json(res, 404, { error: 'sem visualização 3D' });
      const man = await (await fetch(j.imageUrl)).json();
      const ok = (x) => /^[a-f0-9]{32}$/i.test(String(x || ''));
      if (!ok(man.obj)) return json(res, 404, { error: 'sem visualização 3D' });
      return json(res, 200, { obj: '/api/cdn/' + man.obj, mtl: ok(man.mtl) ? '/api/cdn/' + man.mtl : null });
    }

    // ---- Arquivos do CDN do Roblox (só nomes de 32 letras/números; evita abrir qualquer endereço) ----
    if (p.startsWith('/api/cdn/')) {
      const hash = (p.split('/')[3] || '').replace(/\.[A-Za-z0-9]+$/, '');
      if (!/^[a-f0-9]{32}$/i.test(hash)) { res.writeHead(400); return res.end(); }
      let n = 31;
      for (const ch of hash) n ^= ch.charCodeAt(0);
      const first = n % 8;
      const order = [first].concat([0, 1, 2, 3, 4, 5, 6, 7].filter((x) => x !== first));
      for (const k of order) {
        const r = await fetch(`https://t${k}.rbxcdn.com/${hash}`).catch(() => null);
        if (r && r.ok) {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 20 * 1024 * 1024) { res.writeHead(413); return res.end(); }
          res.writeHead(200, {
            'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
            'Cache-Control': 'public, max-age=86400',
          });
          return res.end(buf);
        }
      }
      res.writeHead(404);
      return res.end();
    }

    // ---- Cores do corpo do avatar (para o personagem 3D do Play) ----
    if (p === '/api/avatar-info') {
      const s = session(req);
      if (!s) return json(res, 401, { error: 'conecte seu nome de usuário' });
      if (limited(clientIp(req), 'avinfo', 120)) return json(res, 429, { error: 'muitas buscas' });
      const r = await fetch(`https://avatar.roblox.com/v1/users/${encodeURIComponent(s.id)}/avatar`);
      const j = await r.json();
      return json(res, 200, { bodyColors: j.bodyColors || null, bodyColor3s: j.bodyColor3s || null });
    }

    // ---- Jogos públicos da conta (só lista; não dá acesso para editar) ----
    if (p === '/api/mygames') {
      const s = session(req);
      if (!s) return json(res, 401, { error: 'conecte seu nome de usuário' });
      if (limited(clientIp(req), 'mygames', 60)) return json(res, 429, { error: 'muitas buscas' });
      const r = await fetch(`https://games.roblox.com/v2/users/${encodeURIComponent(s.id)}/games?limit=50&sortOrder=Desc`);
      const j = await r.json();
      const games = (j.data || []).map((g) => ({
        id: String(g.id),
        placeId: String((g.rootPlace && g.rootPlace.id) || ''),
        name: String(g.name || 'Jogo').slice(0, 60),
        visits: g.placeVisits != null ? g.placeVisits : null,
      })).filter((g) => /^\d+$/.test(g.id) && /^\d+$/.test(g.placeId));
      return json(res, 200, { games });
    }

    // ---- Ícone de um jogo ----
    if (p.startsWith('/api/gicon/')) {
      const id = p.split('/')[3] || '';
      if (!/^\d+$/.test(id)) { res.writeHead(400); return res.end(); }
      return await thumb(res, `https://thumbnails.roblox.com/v1/games/icons?universeIds=${id}&size=150x150&format=Png`);
    }

    // ---- Publicar jogo (link sem lista pública) ----
    if (p === '/api/publish' && req.method === 'POST') {
      if (limited(clientIp(req), 'publish', 20)) return json(res, 429, { error: 'limite de publicações por hora atingido' });
      let body;
      try { body = JSON.parse(await readBody(req, 8 * 1024 * 1024)); } catch (e) { return json(res, 413, { error: 'jogo grande demais ou inválido' }); }
      const d = body && body.data;
      if (!d || typeof d !== 'object' || !Array.isArray(d.o)) return json(res, 400, { error: 'dados inválidos' });
      const id = b64u(crypto.randomBytes(6));
      fs.writeFileSync(path.join(GAMES_DIR, id + '.json'), JSON.stringify(d));
      return json(res, 200, { id });
    }

    if (p.startsWith('/api/game/')) {
      const id = p.split('/')[3] || '';
      if (!/^[A-Za-z0-9_-]{6,16}$/.test(id)) { res.writeHead(400); return res.end(); }
      const f = path.join(GAMES_DIR, id + '.json');
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(f));
    }

    // ---- AnyBlock: jogos em destaque (escolhidos por você na variável ANYBLOCK_FEATURED) ----
    if (p === '/api/featured') {
      const ids = String(process.env.ANYBLOCK_FEATURED || '').split(',').map((x) => x.trim())
        .filter((x) => /^[A-Za-z0-9_-]{6,16}$/.test(x)).slice(0, 12);
      const games = [];
      for (const id of ids) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(GAMES_DIR, id + '.json'), 'utf8'));
          const m = d.meta || {};
          const img = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(m.img || '') ? m.img : null;
          games.push({
            id,
            nome: String(m.nome || 'Jogo sem nome').slice(0, 40),
            desc: String(m.desc || '').slice(0, 200),
            genero: String(m.genero || '').slice(0, 20),
            img,
          });
        } catch (e) { /* o jogo sumiu (o servidor reiniciou): ignora */ }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ games }));
    }

    if (p === '/anyblock' || p === '/anyblock/') {
      const f = path.join(__dirname, 'anyblock.html');
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end('anyblock.html não encontrado'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(f));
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

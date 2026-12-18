// server.js - Backend Unificado para DexStudio e AnyBlock (Node 18+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ANYBLOCK_URL = (process.env.ANYBLOCK_URL || BASE + '/anyblock').replace(/\/$/, '');
const CLIENT_ID = process.env.ROBLOX_CLIENT_ID;
const CLIENT_SECRET = process.env.ROBLOX_CLIENT_SECRET;

const sessions = new Map();
const pending = new Map();
const GAMES_DIR = process.env.GAMES_DIR || path.join(__dirname, 'games');
fs.mkdirSync(GAMES_DIR, { recursive: true });

const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Libera CORS para o AnyBlock em outro repositório/domínio se conectar aqui
function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, max) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > max) { no(new Error('grande')); req.destroy(); return; } c.push(d); });
    req.on('end', () => ok(Buffer.concat(c).toString('utf8')));
    req.on('error', no);
  });
}

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
const session = (req) => sessions.get(cookies(req).dex_sid) || null;
const cookieHeader = (sid) => `dex_sid=${sid}; HttpOnly; Path=/; SameSite=None; Max-Age=2592000; Secure`;

async function thumb(res, url) {
  const r = await fetch(url);
  const j = await r.json();
  const img = j.data && j.data[0] && j.data[0].imageUrl;
  if (!img) { res.writeHead(404); return res.end(); }
  const ir = await fetch(img);
  res.writeHead(200, { 'Content-Type': ir.headers.get('content-type') || 'image/png', 'Cache-Control': 'private, max-age=300' });
  res.end(Buffer.from(await ir.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    const u = new URL(req.url, BASE);
    const p = u.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    // 1. Login por Nome de Usuário Público ou OAuth2
    if (p === '/auth/roblox') {
      if (!CLIENT_ID) {
        res.writeHead(302, { Location: '/?login=username' });
        return res.end();
      }
      const state = b64u(crypto.randomBytes(16));
      const verifier = b64u(crypto.randomBytes(32));
      const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
      pending.set(state, verifier);
      setTimeout(() => pending.delete(state), 600000);
      const a = new URL('https://roblox.com');
      a.search = new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: BASE + '/auth/callback',
        scope: 'openid profile', response_type: 'code', state,
        code_challenge: challenge, code_challenge_method: 'S256',
      }).toString();
      res.writeHead(302, { Location: a.toString() });
      return res.end();
    }

    if (p === '/auth/callback') {
      const code = u.searchParams.get('code');
      const verifier = pending.get(u.searchParams.get('state'));
      if (!code || !verifier) { res.writeHead(400); return res.end('Sessão expirada'); }
      pending.delete(u.searchParams.get('state'));
      const tr = await fetch('https://roblox.com', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET, redirect_uri: BASE + '/auth/callback', code_verifier: verifier,
        }),
      });
      const tk = await tr.json();
      if (!tk.access_token) { res.writeHead(400); return res.end('Falha OAuth'); }
      const ur = await fetch('https://roblox.com', { headers: { Authorization: 'Bearer ' + tk.access_token } });
      const info = await ur.json();
      const sid = b64u(crypto.randomBytes(24));
      sessions.set(sid, { id: info.sub, name: info.nickname || info.preferred_username || 'Jogador' });
      res.writeHead(302, { 'Set-Cookie': cookieHeader(sid), Location: '/' });
      return res.end();
    }

    if (p === '/api/lookup') {
      const name = (u.searchParams.get('name') || '').trim().replace(/^@/, '');
      if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return json(res, 400, { error: 'Nome inválido' });
      const r = await fetch('https://roblox.com', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }),
      });
      const j = await r.json();
      const d = j.data && j.data[0];
      if (!d) return json(res, 404, { error: 'Usuário não encontrado' });
      const sid = b64u(crypto.randomBytes(24));
      const shown = d.displayName || d.name;
      sessions.set(sid, { id: String(d.id), name: shown, guest: true });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookieHeader(sid) });
      return res.end(JSON.stringify({ id: String(d.id), name: shown }));
    }

    if (p === '/api/me') {
      const s = session(req);
      return json(res, 200, s ? { id: s.id, name: s.name } : { anon: true });
    }

    // 2. Dados completos do Avatar 3D (Cores do corpo + Roupas/Acessórios)
    if (p === '/api/avatar-3d') {
      const s = session(req);
      if (!s) return json(res, 401, { error: 'Não conectado' });
      const [avRes, thumbRes] = await Promise.all([
        fetch(`https://roblox.com{s.id}/avatar`),
        fetch(`https://roblox.com{s.id}`)
      ]);
      const avData = await avRes.json();
      const thumbData = await thumbRes.json();
      let model3d = null;
      if (thumbData.imageUrl) {
        const man = await (await fetch(thumbData.imageUrl)).json();
        if (man.obj) model3d = { obj: '/api/cdn/' + man.obj, mtl: man.mtl ? '/api/cdn/' + man.mtl : null };
      }
      return json(res, 200, {
        userId: s.id,
        name: s.name,
        bodyColor3s: avData.bodyColor3s || null,
        assets: avData.assets || [],
        model3d
      });
    }

    // 3. Creator Store + Modelo 3D OBJ/MTL
    if (p === '/api/toolbox') {
      const q = (u.searchParams.get('q') || '').trim() || 'house';
      const r = await fetch('https://roblox.com?' + new URLSearchParams({ keyword: q, limit: '20' }));
      const raw = await r.json();
      const ids = (raw.data || []).map((x) => String(x.id || (x.asset && x.asset.id))).filter((x) => /^\d+$/.test(x)).slice(0, 20);
      const det = {};
      if (ids.length) {
        const dr = await fetch('https://roblox.com' + ids.join(','));
        const dj = await dr.json();
        (dj.data || []).forEach((d) => { const a = d.asset || d; det[String(a.id)] = { name: a.name, creator: d.creator && d.creator.name }; });
      }
      const list = ids.map((id) => ({ id, name: (det[id] && det[id].name) || 'Modelo ' + id, creator: (det[id] && det[id].creator) || '' }));
      return json(res, 200, { data: list });
    }

    if (p.startsWith('/api/model3d/')) {
      const id = p.split('/')[3] || '';
      if (!/^\d+$/.test(id)) return json(res, 400, { error: 'ID inválido' });
      const r = await fetch(`https://roblox.com{id}`);
      const j = await r.json();
      if (j.state === 'Pending' || j.state === 'InReview') return json(res, 202, { state: j.state });
      if (!j.imageUrl) return json(res, 404, { error: 'Sem 3D' });
      const man = await (await fetch(j.imageUrl)).json();
      if (!man.obj) return json(res, 404, { error: 'Sem OBJ' });
      return json(res, 200, { obj: '/api/cdn/' + man.obj, mtl: man.mtl ? '/api/cdn/' + man.mtl : null });
    }

    if (p.startsWith('/api/cdn/')) {
      const hash = (p.split('/')[3] || '').replace(/\.[A-Za-z0-9]+$/, '');
      if (!/^[a-f0-9]{32}$/i.test(hash)) { res.writeHead(400); return res.end(); }
      let n = 31;
      for (const ch of hash) n ^= ch.charCodeAt(0);
      const first = n % 8;
      const order = [first, ...[0, 1, 2, 3, 4, 5, 6, 7].filter((x) => x !== first)];
      for (const k of order) {
        const r = await fetch(`https://t${k}about:sanitized{hash}`).catch(() => null);
        if (r && r.ok) {
          const buf = Buffer.from(await r.arrayBuffer());
          res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'text/plain', 'Cache-Control': 'public, max-age=86400' });
          return res.end(buf);
        }
      }
      res.writeHead(404); return res.end();
    }

    if (p.startsWith('/api/thumb/')) {
      const id = p.split('/')[3] || '';
      return await thumb(res, `https://roblox.com{id}&size=150x150&format=Png`);
    }

    // 4. Publicar Jogo e Retornar Link Direto do AnyBlock
    if (p === '/api/publish' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
      const d = body && body.data;
      if (!d || !Array.isArray(d.o)) return json(res, 400, { error: 'Dados inválidos' });
const id = b64u(crypto.randomBytes(6));
d.createdAt = Date.now();
fs.writeFileSync(path.join(GAMES_DIR, id + '.json'), JSON.stringify(d));
// Retorna o ID e o link pronto apontando para o AnyBlock
return json(res, 200, { id, playUrl: ${ANYBLOCK_URL}/?game=${id} });
}
// Lista TODOS os jogos salvos para o catálogo do AnyBlock
if (p === '/api/games') {
const files = fs.readdirSync(GAMES_DIR).filter(f => f.endsWith('.json'));
const games = [];
for (const file of files) {
try {
const id = file.replace('.json', '');
const d = JSON.parse(fs.readFileSync(path.join(GAMES_DIR, file), 'utf8'));
const m = d.meta || {};
games.push({
id,
nome: String(m.nome || 'Mundo sem nome').slice(0, 40),
desc: String(m.desc || 'Criado no DexStudio').slice(0, 150),
genero: String(m.genero || 'Aventura').slice(0, 20),
autor: String(m.autor || 'Criador').slice(0, 30),
img: m.img || null,
createdAt: d.createdAt || 0
});
} catch (e) {}
}
games.sort((a, b) => b.createdAt - a.createdAt);
return json(res, 200, { games });
}
if (p.startsWith('/api/game/')) {
const id = p.split('/')[3] || '';
const f = path.join(GAMES_DIR, id + '.json');
if (!fs.existsSync(f)) return json(res, 404, { error: 'Jogo não encontrado' });
res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
return res.end(fs.readFileSync(f));
}
// Servir páginas locais se estiverem no mesmo repositório
if (p === '/' || p === '/index.html') {
const f = path.join(__dirname, 'index.html');
if (!fs.existsSync(f)) { res.writeHead(404); return res.end('index.html não encontrado'); }
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
return res.end(fs.readFileSync(f));
}
if (p === '/anyblock' || p === '/anyblock/') {
const f = path.join(__dirname, 'anyblock.html');
if (!fs.existsSync(f)) { res.writeHead(404); return res.end('anyblock.html não encontrado'); }
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
return res.end(fs.readFileSync(f));
}
res.writeHead(404); res.end('Não encontrado');
} catch (e) {
console.error(e);
json(res, 500, { error: 'Erro interno' });
}
});
server.listen(PORT, () => console.log('Servidor rodando na porta ' + PORT));

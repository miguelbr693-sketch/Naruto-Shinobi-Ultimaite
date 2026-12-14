// Servidor — Naruto Shinobi Ultimate
// Duelos por código + contas, amigos, favoritos, caixa de entrada e chat.
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { promisify } = require('util');
const { Server } = require('socket.io');

const scrypt = promisify(crypto.scrypt);
const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 25000,
  maxHttpBufferSize: 1e5,
});

app.set('trust proxy', true);
// Compressão (opcional): o HTML do jogo é grande. Se o pacote não estiver instalado, segue sem ele.
try { app.use(require('compression')({ threshold: 1024 })); } catch (_) { console.log('compression não instalado — servindo sem compressão.'); }
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
app.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size, users: Object.keys(db.users).length, storage: pool ? 'postgres' : 'arquivo' }));

// Os arquivos do jogo ficam na raiz do repositório (ou em public/).
// Arquivos do servidor ficam bloqueados para ninguém baixar.
const BLOQUEADOS = /^\/(server\.js|package(-lock)?\.json|node_modules|\.git|readme\.md|data)/i;
app.use((req, res, next) => (BLOQUEADOS.test(req.path) ? res.status(404).end() : next()));
const staticOpts = {
  dotfiles: 'ignore',
  setHeaders: (res, file) => { if (/\.html?$/i.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
};
app.use(express.static(path.join(__dirname, 'public'), staticOpts));
app.use(express.static(__dirname, staticOpts));

// Página do jogo: usa index.html (na raiz ou em public/); se não houver, usa o primeiro
// arquivo naruto*.html encontrado (ex.: naruto_shinobi_ultimate_RANQUEADO_CORRIGIDO.html).
function acharJogo() {
  for (const dir of [path.join(__dirname, 'public'), __dirname]) {
    try {
      const arquivos = fs.readdirSync(dir).filter((f) => /\.html?$/i.test(f));
      const f = arquivos.includes('index.html') ? 'index.html' : arquivos.find((x) => /^naruto/i.test(x)) || arquivos[0];
      if (f) return path.join(dir, f);
    } catch (_) {}
  }
  return null;
}
app.get('/', (req, res) => {
  const jogo = acharJogo();
  if (jogo) return res.set('Cache-Control', 'no-cache').sendFile(jogo);
  let lista = [];
  try { lista = fs.readdirSync(__dirname); } catch (_) {}
  res.status(404).type('text/plain').send('HTML do jogo nao encontrado em ' + __dirname + '\nArquivos vistos: ' + lista.join(', '));
});

/* ======================================================================
   ARMAZENAMENTO (contas, amizades, chat)
   - Padrão: arquivo no disco do servidor. ATENÇÃO: no plano grátis do Render o disco
     é apagado a cada deploy/reinício, então as contas se perdem.
   - Para guardar de verdade: crie um banco Postgres grátis (Neon/Supabase) e coloque a
     conexão na variável de ambiente DATABASE_URL do Render.
   ====================================================================== */
const DATA_FILE = process.env.DATA_FILE || path.join(os.tmpdir(), 'naruto-shinobi-data.json');
let pool = null;
let db = { users: {}, names: {}, chats: {} };

async function loadDb() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } });
    let lastErr;
    for (let i = 1; i <= 5; i++) {
      try {
        await pool.query('create table if not exists nsu_state (id int primary key, data jsonb not null)');
        const r = await pool.query('select data from nsu_state where id = 1');
        if (r.rows[0]) db = r.rows[0].data;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        console.error('Banco indisponível (tentativa ' + i + '/5): ' + e.message);
        await new Promise((res) => setTimeout(res, 3000));
      }
    }
    // Nunca sobe com dados vazios por cima de um banco que não conseguimos ler.
    if (lastErr) { console.error('Não consegui ler o banco. Encerrando para não apagar as contas.'); process.exit(1); }
  } else {
    try {
      if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    } catch (e) {
      console.error('Erro ao ler ' + DATA_FILE + ': ' + e.message);
    }
  }
  db.users = db.users || {};
  db.names = db.names || {};
  db.chats = db.chats || {};
  console.log('Dados carregados: ' + Object.keys(db.users).length + ' contas (' + (pool ? 'postgres' : DATA_FILE) + ')');
}
let saveTimer = null;
async function persist() {
  const json = JSON.stringify(db);
  try {
    if (pool) await pool.query('insert into nsu_state (id, data) values (1, $1::jsonb) on conflict (id) do update set data = excluded.data', [json]);
    else {
      await fs.promises.writeFile(DATA_FILE + '.tmp', json);
      await fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE);
    }
  } catch (e) {
    console.error('Erro ao salvar:', e.message);
  }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; persist(); }, 1500);
}
async function flushAndExit() {
  if (saveTimer) clearTimeout(saveTimer);
  await persist();
  process.exit(0);
}
process.on('SIGTERM', flushAndExit);
process.on('SIGINT', flushAndExit);

/* ======================================================================
   CONTAS
   ====================================================================== */
const NAME_RE = /^[\p{L}\p{N}_.-]{3,16}$/u;
const rid = () => crypto.randomBytes(6).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const hits = new Map(); // limite de tentativas em memória
function hit(key, max, ms) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now > h.reset) { hits.set(key, { n: 1, reset: now + ms }); return true; }
  return ++h.n <= max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.reset) hits.delete(k); }, 60000);

function newUserId() {
  for (let i = 0; i < 200; i++) {
    const id = String(Math.floor(10000000 + Math.random() * 90000000));
    if (!db.users[id]) return id;
  }
  return null;
}
async function hashPw(pw, salt) {
  return (await scrypt(pw, salt, 64)).toString('hex');
}
const isOnline = (id) => { const r = io.sockets.adapter.rooms.get('u:' + id); return !!r && r.size > 0; };

function snapshot(u) {
  return {
    me: { id: u.id, name: u.name },
    friends: u.friends.filter((id) => db.users[id]).map((id) => ({
      id, name: db.users[id].name, online: isOnline(id), fav: u.favs.includes(id), unread: u.unread[id] || 0,
    })),
    inbox: u.inbox.slice(-60).map((i) => ({ id: i.id, type: i.type, from: i.from, fromName: i.fromName, text: i.text, ts: i.ts })),
  };
}
function pushState(id) {
  const u = db.users[id];
  if (u) io.to('u:' + id).emit('social:state', snapshot(u));
}
const pairKey = (a, b) => (a < b ? a + ':' + b : b + ':' + a);
const ID_RE = /^[\p{L}\p{N}_]{3,16}$/u;
function findUser(raw) {
  const id = String(raw || '').trim();
  if (db.users[id]) return db.users[id];
  const low = id.toLowerCase();
  return Object.values(db.users).find((x) => x.id.toLowerCase() === low) || null;
}
// Troca o ID de uma conta e atualiza tudo que apontava para o ID antigo.
function changeId(u, newId) {
  const old = u.id;
  const sids = [...(io.sockets.adapter.rooms.get('u:' + old) || [])];
  delete db.users[old];
  u.id = newId;
  db.users[newId] = u;
  db.names[u.name.toLowerCase()] = newId;
  for (const x of Object.values(db.users)) {
    x.friends = x.friends.map((i) => (i === old ? newId : i));
    x.favs = x.favs.map((i) => (i === old ? newId : i));
    x.inbox.forEach((i) => { if (i.from === old) i.from = newId; });
    if (x.unread[old] !== undefined) { x.unread[newId] = x.unread[old]; delete x.unread[old]; }
  }
  for (const k of Object.keys(db.chats)) {
    const parts = k.split(':');
    if (!parts.includes(old)) continue;
    const msgs = db.chats[k];
    delete db.chats[k];
    const a = parts[0] === old ? newId : parts[0];
    const b = parts[1] === old ? newId : parts[1];
    msgs.forEach((m) => { if (m.from === old) m.from = newId; if (m.to === old) m.to = newId; });
    db.chats[pairKey(a, b)] = msgs;
  }
  for (const sid of sids) {
    const so = io.sockets.sockets.get(sid);
    if (!so) continue;
    so.leave('u:' + old);
    so.join('u:' + newId);
    so.data.uid = newId;
  }
}
const lastOnlineNotice = new Map();

function attach(socket, u) {
  if (socket.data.uid && socket.data.uid !== u.id) detach(socket);
  const wasOnline = isOnline(u.id);
  socket.data.uid = u.id;
  socket.join('u:' + u.id);
  pushState(u.id);
  if (!wasOnline) {
    u.friends.forEach(pushState);
    // Avisa quem favoritou este jogador (no máx. 1 aviso a cada 2 minutos por par)
    u.friends.forEach((fid) => {
      const f = db.users[fid];
      if (!f || !f.favs.includes(u.id) || !isOnline(fid)) return;
      const k = fid + '>' + u.id;
      if (Date.now() - (lastOnlineNotice.get(k) || 0) < 120000) return;
      lastOnlineNotice.set(k, Date.now());
      io.to('u:' + fid).emit('friend:online', { id: u.id, name: u.name });
    });
  }
}
function detach(socket) {
  const uid = socket.data.uid;
  if (!uid) return;
  socket.data.uid = null;
  socket.leave('u:' + uid);
  const u = db.users[uid];
  if (u && !isOnline(uid)) u.friends.forEach(pushState);
}

function befriend(a, b) {
  if (!a.friends.includes(b.id)) a.friends.push(b.id);
  if (!b.friends.includes(a.id)) b.friends.push(a.id);
  a.inbox = a.inbox.filter((i) => !(i.type === 'friend_request' && i.from === b.id));
  b.inbox = b.inbox.filter((i) => !(i.type === 'friend_request' && i.from === a.id));
}

io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.joinTries = 0;
  const ip = String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '?').split(',')[0].trim();

  const safe = (ack) => (typeof ack === 'function' ? ack : () => {});
  // registra um evento social que exige estar logado
  const authed = (ev, fn) => socket.on(ev, async (data, ack) => {
    ack = safe(typeof data === 'function' ? data : ack);
    if (typeof data === 'function') data = {};
    const u = db.users[socket.data.uid];
    if (!u) return ack({ ok: false, error: 'Entre na sua conta primeiro.', code: 'auth' });
    try { await fn(u, data || {}, ack); } catch (e) { console.error(ev, e); ack({ ok: false, error: 'Erro no servidor.' }); }
  });

  /* ---------- login / cadastro ---------- */
  socket.on('auth:register', async (d, ack) => {
    ack = safe(ack);
    try {
      if (!hit('reg:' + ip, 10, 3600000)) return ack({ ok: false, error: 'Muitas contas criadas daqui. Tente mais tarde.' });
      const name = String((d && d.name) || '').trim();
      const pw = String((d && d.password) || '');
      if (!NAME_RE.test(name)) return ack({ ok: false, error: 'Nome: 3 a 16 letras, números, _ . ou - (sem espaços).' });
      if (pw.length < 4 || pw.length > 64) return ack({ ok: false, error: 'A senha precisa ter de 4 a 64 caracteres.' });
      const key = name.toLowerCase();
      if (db.names[key]) return ack({ ok: false, error: 'Esse nome já está em uso. Escolha outro.' });
      const id = newUserId();
      if (!id) return ack({ ok: false, error: 'Servidor cheio. Tente de novo.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const token = crypto.randomBytes(32).toString('hex');
      const u = {
        id, name, salt, hash: await hashPw(pw, salt), created: Date.now(),
        friends: [], favs: [], inbox: [], unread: {}, sessions: [sha(token)],
      };
      if (db.names[key]) return ack({ ok: false, error: 'Esse nome já está em uso. Escolha outro.' });
      db.users[id] = u;
      db.names[key] = id;
      save();
      attach(socket, u);
      ack({ ok: true, user: { id, name }, token });
    } catch (e) { console.error(e); ack({ ok: false, error: 'Erro no servidor.' }); }
  });

  socket.on('auth:login', async (d, ack) => {
    ack = safe(ack);
    try {
      if (!hit('login:' + ip, 15, 300000)) return ack({ ok: false, error: 'Muitas tentativas. Espere alguns minutos.' });
      const name = String((d && d.name) || '').trim().toLowerCase();
      const pw = String((d && d.password) || '');
      const u = db.users[db.names[name]];
      const bad = { ok: false, error: 'Nome ou senha incorretos.' };
      if (!u || pw.length > 64) return ack(bad);
      const h = Buffer.from(await hashPw(pw, u.salt), 'hex');
      if (!crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'))) return ack(bad);
      const token = crypto.randomBytes(32).toString('hex');
      u.sessions = [...u.sessions.slice(-4), sha(token)];
      save();
      attach(socket, u);
      ack({ ok: true, user: { id: u.id, name: u.name }, token });
    } catch (e) { console.error(e); ack({ ok: false, error: 'Erro no servidor.' }); }
  });

  socket.on('auth:resume', (d, ack) => {
    ack = safe(ack);
    if (!hit('resume:' + ip, 60, 300000)) return ack({ ok: false, error: 'Muitas tentativas.' });
    const u = db.users[String((d && d.id) || '')];
    if (!u || typeof d.token !== 'string' || !u.sessions.includes(sha(d.token))) return ack({ ok: false, code: 'invalid', error: 'Sessão expirada. Entre de novo.' });
    attach(socket, u);
    ack({ ok: true, user: { id: u.id, name: u.name } });
  });

  socket.on('auth:logout', (d, ack) => {
    ack = safe(ack);
    const u = db.users[socket.data.uid];
    if (u && d && typeof d.token === 'string') { u.sessions = u.sessions.filter((s) => s !== sha(d.token)); save(); }
    detach(socket);
    ack({ ok: true });
  });

  /* ---------- amigos ---------- */
  authed('friend:request', (u, d, ack) => {
    if (!hit('freq:' + u.id, 30, 3600000)) return ack({ ok: false, error: 'Muitos pedidos. Tente mais tarde.' });
    const t = findUser(d.id);
    if (!t) return ack({ ok: false, error: 'ID não encontrado. Confira se digitou certo.' });
    if (t.id === u.id) return ack({ ok: false, error: 'Esse é o seu próprio ID!' });
    if (u.friends.includes(t.id)) return ack({ ok: false, error: 'Vocês já são amigos.' });
    if (u.inbox.some((i) => i.type === 'friend_request' && i.from === t.id)) {
      befriend(u, t);
      t.inbox.push({ id: rid(), type: 'info', text: u.name + ' aceitou seu pedido de amizade!', ts: Date.now() });
      save(); pushState(u.id); pushState(t.id);
      return ack({ ok: true, msg: 'Vocês agora são amigos de ' + t.name + '!' });
    }
    if (t.inbox.some((i) => i.type === 'friend_request' && i.from === u.id)) return ack({ ok: false, error: 'Você já enviou um pedido para ' + t.name + '.' });
    t.inbox.push({ id: rid(), type: 'friend_request', from: u.id, fromName: u.name, ts: Date.now() });
    if (t.inbox.length > 100) t.inbox.shift();
    save(); pushState(t.id);
    io.to('u:' + t.id).emit('notice', { kind: 'request', text: u.name + ' quer ser seu amigo!' });
    ack({ ok: true, msg: 'Pedido enviado para ' + t.name + '!' });
  });

  authed('friend:respond', (u, d, ack) => {
    const item = u.inbox.find((i) => i.type === 'friend_request' && i.from === d.from);
    if (!item) return ack({ ok: false, error: 'Pedido não encontrado.' });
    const t = db.users[item.from];
    u.inbox = u.inbox.filter((i) => i !== item);
    if (t && d.accept === true) {
      befriend(u, t);
      t.inbox.push({ id: rid(), type: 'info', text: u.name + ' aceitou seu pedido de amizade!', ts: Date.now() });
      io.to('u:' + t.id).emit('notice', { kind: 'info', text: u.name + ' aceitou seu pedido de amizade!' });
      pushState(t.id);
    }
    save(); pushState(u.id);
    ack({ ok: true });
  });

  authed('friend:remove', (u, d, ack) => {
    const t = db.users[d.id];
    if (!u.friends.includes(d.id)) return ack({ ok: false });
    u.friends = u.friends.filter((x) => x !== d.id);
    u.favs = u.favs.filter((x) => x !== d.id);
    delete u.unread[d.id];
    if (t) { t.friends = t.friends.filter((x) => x !== u.id); t.favs = t.favs.filter((x) => x !== u.id); delete t.unread[u.id]; }
    delete db.chats[pairKey(u.id, d.id)];
    save(); pushState(u.id); if (t) pushState(t.id);
    ack({ ok: true });
  });

  authed('friend:fav', (u, d, ack) => {
    if (!u.friends.includes(d.id)) return ack({ ok: false });
    u.favs = u.favs.filter((x) => x !== d.id);
    if (d.fav === true) u.favs.push(d.id);
    save(); pushState(u.id);
    ack({ ok: true });
  });

  authed('inbox:dismiss', (u, d, ack) => {
    u.inbox = u.inbox.filter((i) => !(i.type === 'info' && (d.all === true || i.id === d.id)));
    save(); pushState(u.id); ack({ ok: true });
  });

  /* ---------- perfil: trocar nome e ID ---------- */
  const sessionOk = (u, token) => typeof token === 'string' && u.sessions.includes(sha(token));
  authed('account:rename', (u, d, ack) => {
    if (!sessionOk(u, d.token)) return ack({ ok: false, error: 'Sessão inválida. Entre de novo.' });
    if (!hit('rename:' + u.id, 10, 3600000)) return ack({ ok: false, error: 'Muitas mudanças. Tente mais tarde.' });
    const name = String(d.name || '').trim();
    if (!NAME_RE.test(name)) return ack({ ok: false, error: 'Nome: 3 a 16 letras, números ou _ (sem espaços).' });
    const key = name.toLowerCase();
    if (db.names[key] && db.names[key] !== u.id) return ack({ ok: false, error: 'Esse nome já está em uso.' });
    delete db.names[u.name.toLowerCase()];
    u.name = name;
    db.names[key] = u.id;
    // atualiza o nome nos pedidos de amizade que este jogador já enviou
    Object.values(db.users).forEach((x) => x.inbox.forEach((i) => { if (i.from === u.id) i.fromName = name; }));
    save();
    pushState(u.id); u.friends.forEach(pushState);
    ack({ ok: true, user: { id: u.id, name: u.name } });
  });

  authed('account:set_id', (u, d, ack) => {
    if (!sessionOk(u, d.token)) return ack({ ok: false, error: 'Sessão inválida. Entre de novo.' });
    if (!hit('setid:' + u.id, 10, 3600000)) return ack({ ok: false, error: 'Muitas mudanças. Tente mais tarde.' });
    const id = String(d.id || '').trim();
    if (!ID_RE.test(id)) return ack({ ok: false, error: 'ID: 3 a 16 letras, números ou _ (sem espaços).' });
    if (id === u.id) return ack({ ok: true, user: { id: u.id, name: u.name } });
    const low = id.toLowerCase();
    if (Object.values(db.users).some((x) => x !== u && x.id.toLowerCase() === low)) return ack({ ok: false, error: 'Esse ID já está em uso. Escolha outro.' });
    const friends = [...u.friends];
    changeId(u, id);
    save();
    pushState(u.id); friends.forEach(pushState);
    ack({ ok: true, user: { id: u.id, name: u.name } });
  });

  /* ---------- chat ---------- */
  authed('chat:history', (u, d, ack) => {
    if (!u.friends.includes(d.with)) return ack({ ok: false });
    ack({ ok: true, messages: (db.chats[pairKey(u.id, d.with)] || []).slice(-100) });
  });

  authed('chat:send', (u, d, ack) => {
    if (!u.friends.includes(d.to)) return ack({ ok: false, error: 'Vocês não são amigos.' });
    const text = String(d.text || '').trim().slice(0, 500);
    if (!text) return ack({ ok: false });
    if (!hit('chat:' + u.id, 40, 60000)) return ack({ ok: false, error: 'Devagar! Muitas mensagens.' });
    const k = pairKey(u.id, d.to);
    const msg = { from: u.id, to: d.to, text, ts: Date.now() };
    const arr = (db.chats[k] = db.chats[k] || []);
    arr.push(msg);
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    const t = db.users[d.to];
    if (t) t.unread[u.id] = (t.unread[u.id] || 0) + 1;
    save();
    io.to('u:' + u.id).to('u:' + d.to).emit('chat:msg', msg);
    if (t) pushState(t.id);
    ack({ ok: true });
  });

  authed('chat:read', (u, d, ack) => {
    if (u.unread[d.with]) { u.unread[d.with] = 0; save(); pushState(u.id); }
    ack({ ok: true });
  });

  /* ---------- duelo por código ---------- */
  socket.on('create_room', (ack) => {
    if (typeof ack !== 'function') return;
    leave(socket, false);
    const code = makeCode();
    if (!code) return ack({ ok: false, error: 'Servidor cheio. Tente de novo.' });
    rooms.set(code, { code, players: [socket.id], fighters: [null, null], turn: 0, started: false, ended: false, created: Date.now() });
    socket.data.room = code;
    socket.join(code);
    ack({ ok: true, code });
  });

  socket.on('join_room', (data, ack) => {
    if (typeof ack !== 'function') return;
    if (++socket.data.joinTries > 30) return ack({ ok: false, error: 'Muitas tentativas. Recarregue o jogo.' });
    const code = data && typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^\d{6}$/.test(code)) return ack({ ok: false, error: 'Digite um código válido de 6 números.' });
    const room = rooms.get(code);
    if (!room) return ack({ ok: false, error: 'Sala não encontrada. Confira o código.' });
    if (room.players.includes(socket.id)) return ack({ ok: false, error: 'Você já está nessa sala.' });
    if (room.players.length >= 2) return ack({ ok: false, error: 'Essa sala já está cheia.' });
    leave(socket, false);
    room.players.push(socket.id);
    socket.data.room = code;
    socket.join(code);
    ack({ ok: true });
    io.to(code).emit('room_ready');
  });

  socket.on('ready', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const room = rooms.get(socket.data.room);
    if (!room || room.players.length < 2) return reply({ ok: false, error: 'Sala indisponível.' });
    if (room.ended) { // revanche: a mesma sala recomeça
      room.ended = false; room.started = false; room.fighters = [null, null]; room.turn = 0;
    } else if (room.started) return reply({ ok: false, error: 'Sala indisponível.' });
    const idx = room.players.indexOf(socket.id);
    if (idx < 0) return reply({ ok: false });
    const f = clean(data && data.fighter);
    if (typeof f.name !== 'string' || !(f.hp > 0) || !(f.maxHp > 0)) return reply({ ok: false, error: 'Ninja inválido.' });
    room.fighters[idx] = f;
    reply({ ok: true });
    if (room.fighters[0] && room.fighters[1]) {
      room.started = true;
      room.turn = 0;
      room.players.forEach((sid, i) => io.to(sid).emit('start', { fighters: room.fighters, idx: i }));
    }
  });

  socket.on('action', (data) => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.started || room.ended || !data) return;
    const idx = room.players.indexOf(socket.id);
    if (idx !== room.turn) return;
    if (!Array.isArray(data.f) || data.f.length !== 2) return;
    const ended = data.ended === true;
    const cur = data.cur;
    if (!ended && cur !== (idx === 0 ? 2 : 1)) return;
    let winner = null;
    if (ended) {
      if (data.winner !== 0 && data.winner !== 1) return;
      winner = data.winner;
    }
    const logs = Array.isArray(data.logs) ? data.logs.slice(0, 12).map((s) => String(s).slice(0, 300)) : [];
    const payload = {
      f: data.f.map(clean),
      cur: ended ? (data.cur === 2 ? 2 : 1) : cur,
      turn: Number.isFinite(data.turn) ? data.turn : 1,
      logs, ended, winner,
    };
    if (ended) {
      room.ended = true; // a sala continua aberta para a revanche
    } else {
      room.turn = cur - 1;
    }
    socket.to(room.code).emit('state', payload);
  });

  socket.on('leave_room', () => leave(socket, true));
  socket.on('disconnect', () => { leave(socket, true); detach(socket); });
});

/* ======================================================================
   SALAS DE DUELO
   ====================================================================== */
/** code -> { code, players:[socketId], fighters:[f0,f1], turn:0|1, started, ended, created } */
const rooms = new Map();
function makeCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    if (!rooms.has(c)) return c;
  }
  return null;
}
function clean(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (++n > 120) break;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && v.length <= 160) out[k] = v;
  }
  return out;
}
function leave(socket, notify = true) {
  const code = socket.data.room;
  if (!code) return;
  socket.data.room = null;
  socket.leave(code);
  const room = rooms.get(code);
  if (!room) return;
  rooms.delete(code);
  for (const sid of room.players) {
    if (sid === socket.id) continue;
    const other = io.sockets.sockets.get(sid);
    if (!other) continue;
    other.data.room = null;
    other.leave(code);
    if (notify) other.emit('opponent_left');
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) if (now - r.created > 3 * 3600 * 1000) rooms.delete(code);
}, 10 * 60 * 1000);

loadDb().then(() => server.listen(PORT, () => console.log('Servidor na porta ' + PORT)));

'use strict';
const express = require('express');
const compression = require('compression');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/* ===================== banco de dados (arquivo JSON) ===================== */
let db = { users: {}, chats: {}, clubs: {} };
fs.mkdirSync(DATA_DIR, { recursive: true });
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); // arquivo corrompido = para, sem apagar nada

let saveTimer = null;
function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
function save() { if (!saveTimer) saveTimer = setTimeout(flush, 1000); }
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flush(); process.exit(0); });

/* ===================== servidor HTTP ===================== */
const app = express();
app.use(compression());
app.get('/health', (_req, res) => res.set('Access-Control-Allow-Origin', '*').json({ ok: true }));
// aceita o index.html em public/ ou solto ao lado do server.js
const GAME = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));
if (!GAME) console.error('ERRO: index.html não encontrado. Envie o index.html para o repositório.');
app.get(['/', '/index.html'], (_req, res) => GAME ? res.sendFile(GAME) : res.status(404).send('index.html não encontrado no repositório.'));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 100000 });

/* ===================== utilidades ===================== */
const NAME_RE = /^[A-Za-z0-9_À-ÿ]{3,16}$/;
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const num = v => Math.max(0, Math.min(1e7, Math.floor(Number(v) || 0)));
const hash = (pw, salt) => new Promise((res, rej) =>
  crypto.scrypt(pw, salt, 64, (err, key) => err ? rej(err) : res(key.toString('hex'))));
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');

// cada usuário tem uma chave interna fixa (uid); o "id" é público e pode ser trocado
const byName = name => Object.values(db.users).find(u => u.name.toLowerCase() === String(name).toLowerCase());
const byId = id => Object.values(db.users).find(u => u.id.toLowerCase() === String(id).toLowerCase());
function newId() {
  let id;
  do id = String(crypto.randomInt(10000000, 100000000)); while (byId(id));
  return id;
}
const pub = u => ({ id: u.id, name: u.name });

const online = new Map(); // uid -> Set de sockets
const isOnline = uid => online.has(uid);
const toUser = (uid, ev, data) => (online.get(uid) || []).forEach(s => s.emit(ev, data));
const chatKey = (a, b) => [a, b].sort().join(':');

function socialState(u) {
  return {
    me: pub(u),
    friends: Object.keys(u.friends).filter(f => db.users[f]).map(f => ({
      ...pub(db.users[f]), online: isOnline(f), fav: !!u.friends[f].fav, unread: u.friends[f].unread || 0,
    })),
    inbox: u.inbox.map(i => i.type === 'friend_request'
      ? { id: i.id, type: i.type, ts: i.ts, from: db.users[i.from].id, fromName: db.users[i.from].name }
      : i),
  };
}
const push = uid => { const u = db.users[uid]; if (u && isOnline(uid)) toUser(uid, 'social:state', socialState(u)); };
const pushFriends = u => Object.keys(u.friends).forEach(push);

function addInfo(uid, text, extra) {
  const u = db.users[uid];
  u.inbox.push({ id: crypto.randomUUID(), type: 'info', text, ts: Date.now(), ...extra });
  u.inbox = u.inbox.slice(-50);
  toUser(uid, 'notice', { text, kind: 'info' });
  save(); push(uid);
}

/* ===================== sessão ===================== */
function attach(socket, u) {
  detach(socket);
  socket.uid = u.uid;
  const first = !isOnline(u.uid);
  if (first) online.set(u.uid, new Set());
  online.get(u.uid).add(socket);
  push(u.uid);
  if (first) {
    pushFriends(u);
    for (const f of Object.keys(u.friends))
      if (db.users[f] && db.users[f].friends[u.uid] && db.users[f].friends[u.uid].fav) toUser(f, 'friend:online', pub(u));
  }
}
function detach(socket) {
  const uid = socket.uid;
  if (!uid) return;
  socket.uid = null;
  const set = online.get(uid);
  if (!set) return;
  set.delete(socket);
  if (!set.size) { online.delete(uid); if (db.users[uid]) pushFriends(db.users[uid]); }
}
function newSession(u) {
  const token = crypto.randomBytes(24).toString('hex');
  u.sessions = [...u.sessions, tokenHash(token)].slice(-5);
  save();
  return token;
}

/* ===================== salas e duelos ===================== */
const rooms = new Map(); // código -> sala
let queue = [];          // fila do ranqueado

function newRoom(host, extra) {
  let code;
  do code = String(crypto.randomInt(100000, 1000000)); while (rooms.has(code));
  const room = { code, players: [host], ready: new Map(), active: false, cur: 1, ...extra };
  rooms.set(code, room);
  host.room = code;
  return room;
}

function rankedEnd(room, winner, why) {
  const info = room.ranked;
  room.ranked = null;
  [0, 1].forEach(i => {
    const u = db.users[info[i]], other = db.users[info[1 - i]];
    if (!u || !other) return;
    const win = i === winner, before = u.points;
    u.points = Math.max(0, u.points + (win ? 30 : -20));
    u[win ? 'wins' : 'losses']++;
    toUser(u.uid, 'ranked:result', { points: u.points, delta: u.points - before, win, opponent: other.name, why });
  });
  save();
}

function leaveRoom(socket) {
  queue = queue.filter(q => q.socket !== socket);
  const room = rooms.get(socket.room);
  socket.room = null;
  if (!room) return;
  const idx = room.players.indexOf(socket);
  if (idx < 0) return;
  if (room.ranked && room.active) rankedEnd(room, 1 - idx, 'adversário saiu');
  rooms.delete(room.code);
  room.players.forEach(p => {
    if (p === socket) return;
    p.room = null;
    // no ranqueado já encerrado não há revanche para cancelar
    if (!room.isRanked || room.active) p.emit('opponent_left');
  });
}

function startDuel(room) {
  const fighters = room.players.map(p => room.ready.get(p));
  room.ready.clear();
  room.active = true;
  room.cur = 1;
  room.players.forEach((p, idx) => p.emit('start', { idx, fighters }));
}

/* ===================== clubes ===================== */
const clubOf = uid => Object.values(db.clubs).find(c => c.members.includes(uid));
function clubView(c) {
  if (!c) return null;
  return {
    id: c.id, name: c.name, owner: db.users[c.owner].id,
    members: c.members.map(uid => ({ ...pub(db.users[uid]), online: isOnline(uid), points: db.users[uid].points })),
  };
}
function checkClubName(name, self) {
  if (name.length < 3) throw new Error('O nome precisa ter de 3 a 18 letras.');
  if (Object.values(db.clubs).some(c => c !== self && c.name.toLowerCase() === name.toLowerCase()))
    throw new Error('Já existe um clube com esse nome.');
}

/* ===================== eventos ===================== */
const fails = new Map(); // tentativas de login erradas
setInterval(() => fails.clear(), 10 * 60 * 1000).unref();

io.on('connection', socket => {
  // registra um evento; erros viram { ok:false, error }
  function on(ev, fn, needAuth = true) {
    socket.on(ev, async (...args) => {
      const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
      try {
        const data = args[0] && typeof args[0] === 'object' ? args[0] : {};
        const u = db.users[socket.uid];
        if (needAuth && !u) return ack({ ok: false, code: 'auth', error: 'Entre na sua conta.' });
        await fn(data, ack, u);
      } catch (err) {
        if (!err.message) console.error(err);
        ack({ ok: false, error: err.message || 'Erro no servidor.' });
      }
    });
  }
  const fail = msg => { throw new Error(msg); };

  /* ---- conta ---- */
  on('auth:register', async (d, ack) => {
    const name = str(d.name, 17), pw = String(d.password || '');
    if (!NAME_RE.test(name)) fail('Nome: 3 a 16 letras, números ou _.');
    if (pw.length < 4 || pw.length > 64) fail('A senha precisa ter de 4 a 64 caracteres.');
    const salt = crypto.randomBytes(16).toString('hex');
    const passHash = await hash(pw, salt);
    if (byName(name)) fail('Esse nome já está em uso.'); // depois do await, para não duplicar
    const uid = crypto.randomUUID();
    const u = db.users[uid] = { uid, id: newId(), name, salt, passHash, sessions: [], friends: {}, inbox: [], points: 0, wins: 0, losses: 0 };
    const token = newSession(u);
    ack({ ok: true, user: pub(u), token });
    attach(socket, u);
  }, false);

  on('auth:login', async (d, ack) => {
    const name = str(d.name, 17), key = socket.handshake.address + '|' + name.toLowerCase();
    if ((fails.get(key) || 0) >= 8) fail('Muitas tentativas. Aguarde alguns minutos.');
    const u = byName(name);
    const h = await hash(String(d.password || '').slice(0, 64), u ? u.salt : 'x');
    if (!u || h !== u.passHash) { fails.set(key, (fails.get(key) || 0) + 1); fail('Nome ou senha incorretos.'); }
    const token = newSession(u);
    ack({ ok: true, user: pub(u), token });
    attach(socket, u);
  }, false);

  const byToken = t => { const h = tokenHash(t); return Object.values(db.users).find(u => u.sessions.includes(h)); };

  on('auth:resume', (d, ack) => {
    const u = byToken(d.token);
    if (!u) return ack({ ok: false, code: 'invalid' });
    ack({ ok: true, user: pub(u) });
    attach(socket, u);
  }, false);

  on('auth:logout', (d, ack, u) => {
    u.sessions = u.sessions.filter(h => h !== tokenHash(d.token));
    save(); leaveRoom(socket); detach(socket);
    ack({ ok: true });
  });

  function account(ev, change) {
    on(ev, (d, ack) => {
      const u = db.users[socket.uid] || byToken(d.token);
      if (!u) fail('Entre na sua conta.');
      change(u, d);
      save(); ack({ ok: true, user: pub(u) });
      push(u.uid); pushFriends(u);
    }, false);
  }
  account('account:rename', (u, d) => {
    const name = str(d.name, 17);
    if (!NAME_RE.test(name)) fail('Nome: 3 a 16 letras, números ou _.');
    if (byName(name) && byName(name) !== u) fail('Esse nome já está em uso.');
    u.name = name;
  });
  account('account:set_id', (u, d) => {
    const id = str(d.id, 17);
    if (!NAME_RE.test(id)) fail('ID: 3 a 16 letras, números ou _.');
    if (byId(id) && byId(id) !== u) fail('Esse ID já está em uso.');
    u.id = id;
  });

  /* ---- amigos e caixa de entrada ---- */
  function befriend(a, b) {
    a.friends[b.uid] = a.friends[b.uid] || { fav: false, unread: 0 };
    b.friends[a.uid] = b.friends[a.uid] || { fav: false, unread: 0 };
    a.inbox = a.inbox.filter(i => !(i.type === 'friend_request' && i.from === b.uid));
    b.inbox = b.inbox.filter(i => !(i.type === 'friend_request' && i.from === a.uid));
    save();
  }
  on('friend:request', (d, ack, u) => {
    const t = byId(str(d.id, 16));
    if (!t) fail('Não existe jogador com esse ID.');
    if (t === u) fail('Esse é o seu próprio ID.');
    if (u.friends[t.uid]) fail('Vocês já são amigos.');
    if (u.inbox.some(i => i.type === 'friend_request' && i.from === t.uid)) { // os dois pediram
      befriend(u, t); push(u.uid); push(t.uid);
      return ack({ ok: true, msg: 'Agora vocês são amigos!' });
    }
    if (t.inbox.some(i => i.type === 'friend_request' && i.from === u.uid)) fail('Pedido já enviado.');
    if (t.inbox.length >= 50) fail('A caixa de entrada desse jogador está cheia.');
    t.inbox.push({ id: crypto.randomUUID(), type: 'friend_request', from: u.uid, ts: Date.now() });
    save(); push(t.uid);
    toUser(t.uid, 'notice', { text: u.name + ' quer ser seu amigo!', kind: 'request' });
    ack({ ok: true, msg: 'Pedido enviado!' });
  });
  on('friend:respond', (d, ack, u) => {
    const t = byId(str(d.from, 16));
    if (!t || !u.inbox.some(i => i.type === 'friend_request' && i.from === t.uid)) fail('Pedido não encontrado.');
    if (d.accept) { befriend(u, t); addInfo(t.uid, u.name + ' aceitou seu pedido de amizade.'); }
    else u.inbox = u.inbox.filter(i => !(i.type === 'friend_request' && i.from === t.uid));
    save(); ack({ ok: true }); push(u.uid); push(t.uid);
  });
  on('friend:fav', (d, ack, u) => {
    const t = byId(str(d.id, 16));
    if (!t || !u.friends[t.uid]) fail('Amigo não encontrado.');
    u.friends[t.uid].fav = !!d.fav;
    save(); ack({ ok: true }); push(u.uid);
  });
  on('friend:remove', (d, ack, u) => {
    const t = byId(str(d.id, 16));
    if (!t || !u.friends[t.uid]) fail('Amigo não encontrado.');
    delete u.friends[t.uid]; delete t.friends[u.uid]; delete db.chats[chatKey(u.uid, t.uid)];
    save(); ack({ ok: true }); push(u.uid); push(t.uid);
  });
  on('inbox:dismiss', (d, ack, u) => {
    u.inbox = u.inbox.filter(i => i.type !== 'info' || (!d.all && i.id !== d.id));
    save(); ack({ ok: true }); push(u.uid);
  });

  /* ---- chat ---- */
  const friend = (u, id) => { const t = byId(str(id, 16)); if (!t || !u.friends[t.uid]) fail('Vocês não são amigos.'); return t; };
  // mensagens são guardadas com uid; o cliente recebe os ids públicos
  const msgView = m => ({ from: db.users[m.from].id, to: db.users[m.to].id, text: m.text, ts: m.ts });
  on('chat:send', (d, ack, u) => {
    const t = friend(u, d.to), text = str(d.text, 500);
    if (!text) fail('Mensagem vazia.');
    const m = { from: u.uid, to: t.uid, text, ts: Date.now() };
    const k = chatKey(u.uid, t.uid);
    db.chats[k] = [...(db.chats[k] || []), m].slice(-100);
    t.friends[u.uid].unread = (t.friends[u.uid].unread || 0) + 1;
    save(); ack({ ok: true });
    push(t.uid);
    toUser(u.uid, 'chat:msg', msgView(m));
    toUser(t.uid, 'chat:msg', msgView(m));
  });
  on('chat:history', (d, ack, u) => {
    const t = friend(u, d.with);
    ack({ ok: true, messages: (db.chats[chatKey(u.uid, t.uid)] || []).map(msgView) });
  });
  on('chat:read', (d, ack, u) => {
    const t = friend(u, d.with);
    u.friends[t.uid].unread = 0;
    save(); ack({ ok: true }); push(u.uid);
  });

  /* ---- duelo por código (funciona sem conta) ---- */
  on('create_room', (d, ack) => {
    leaveRoom(socket);
    ack({ ok: true, code: newRoom(socket).code });
  }, false);
  on('join_room', (d, ack) => {
    const room = rooms.get(str(d.code, 6));
    if (!room || room.isRanked) fail('Sala não encontrada.');
    if (room.players.includes(socket)) fail('Você já está nessa sala.');
    if (room.players.length >= 2) fail('A sala está cheia.');
    leaveRoom(socket);
    room.players.push(socket);
    socket.room = room.code;
    ack({ ok: true });
    room.players.forEach(p => p.emit('room_ready'));
  }, false);
  on('leave_room', (d, ack) => { leaveRoom(socket); ack({ ok: true }); }, false);
  on('ready', (d, ack) => {
    const room = rooms.get(socket.room);
    if (!room || room.players.length < 2) fail('Sala sem oponente.');
    if (!d.fighter || typeof d.fighter !== 'object') fail('Ninja inválido.');
    room.ready.set(socket, { ...d.fighter, name: str(d.name, 60) });
    ack({ ok: true });
    if (room.ready.size === 2) startDuel(room);
  }, false);
  socket.on('action', s => {
    const room = rooms.get(socket.room);
    if (!room || !room.active || !s || !Array.isArray(s.f) || s.f.length !== 2) return;
    const idx = room.players.indexOf(socket);
    if (idx !== room.cur - 1) return; // não é a vez dele
    room.cur = s.cur === 2 ? 2 : 1;
    room.players[1 - idx].emit('state', s);
    if (s.ended) {
      room.active = false;
      if (room.ranked) rankedEnd(room, s.winner === 1 ? 1 : 0);
    }
  });

  /* ---- convite de duelo entre amigos ---- */
  on('duel:invite', (d, ack, u) => {
    const t = friend(u, d.to);
    if (!isOnline(t.uid)) fail(t.name + ' está offline.');
    leaveRoom(socket);
    const room = newRoom(socket, { invited: t.uid });
    ack({ ok: true, code: room.code });
    toUser(t.uid, 'duel:invited', { code: room.code, from: pub(u) });
  });
  on('duel:decline', (d, ack, u) => {
    const room = rooms.get(str(d.code, 6));
    if (room && room.invited === u.uid && room.players.length === 1) {
      const host = room.players[0];
      rooms.delete(room.code); host.room = null;
      host.emit('duel:declined', { name: u.name });
    }
    ack({ ok: true });
  });

  /* ---- ranqueado ---- */
  on('ranked:queue', (d, ack, u) => {
    if (!d.fighter || typeof d.fighter !== 'object') fail('Ninja inválido.');
    leaveRoom(socket);
    ack({ ok: true });
    const i = queue.findIndex(q => q.socket.uid && q.socket.uid !== u.uid);
    if (i < 0) { queue.push({ socket, fighter: d.fighter }); return; }
    const [other] = queue.splice(i, 1);
    const room = newRoom(other.socket, { isRanked: true, ranked: [other.socket.uid, u.uid] });
    room.players.push(socket); socket.room = room.code;
    room.ready.set(other.socket, other.fighter).set(socket, d.fighter);
    room.players.forEach((p, n) => p.emit('ranked:matched', { opponent: pub(db.users[room.ranked[1 - n]]) }));
    startDuel(room);
  });
  on('ranked:cancel', (d, ack) => { queue = queue.filter(q => q.socket !== socket); ack({ ok: true }); });
  // pontos das partidas contra a IA são informados pelo próprio jogo
  on('ranked:report', (d, ack, u) => {
    u.points = num(d.points); u.wins = num(d.wins); u.losses = num(d.losses);
    save(); ack({ ok: true });
  });
  on('ranked:top', (d, ack) => {
    const all = Object.values(db.users).sort((a, b) => b.points - a.points || b.wins - a.wins);
    const row = (u, i) => ({ rank: i + 1, name: u.name, points: u.points, wins: u.wins, losses: u.losses, me: u.uid === socket.uid });
    const mine = all.findIndex(u => u.uid === socket.uid);
    ack({ ok: true, total: all.length, list: all.slice(0, 50).map(row), me: mine < 0 ? null : row(all[mine], mine) });
  }, false);

  /* ---- clube ---- */
  const myClub = u => clubOf(u.uid) || fail('Você não está em um clube.');
  const ownClub = u => { const c = myClub(u); if (c.owner !== u.uid) fail('Só o líder pode fazer isso.'); return c; };
  const done = (ack, c) => { save(); ack({ ok: true, club: clubView(c) }); };

  on('club:info', (d, ack, u) => ack({ ok: true, club: clubView(clubOf(u.uid)) }));
  on('club:create', (d, ack, u) => {
    if (clubOf(u.uid)) fail('Você já está em um clube.');
    const name = str(d.name, 18);
    checkClubName(name);
    let id;
    do id = crypto.randomBytes(3).toString('hex').toUpperCase(); while (db.clubs[id]);
    db.clubs[id] = { id, name, owner: u.uid, members: [u.uid] };
    done(ack, db.clubs[id]);
  });
  on('club:join', (d, ack, u) => {
    if (clubOf(u.uid)) fail('Saia do seu clube antes de entrar em outro.');
    const q = str(d.id, 18).toLowerCase();
    const c = Object.values(db.clubs).find(c => c.id.toLowerCase() === q || c.name.toLowerCase() === q);
    if (!c) fail('Clube não encontrado.');
    if (c.members.length >= 30) fail('O clube está cheio.');
    c.members.push(u.uid);
    done(ack, c);
  });
  on('club:invite', (d, ack, u) => {
    const c = myClub(u), t = byId(str(d.to, 16));
    if (!t) fail('Jogador não encontrado.');
    if (clubOf(t.uid)) fail(t.name + ' já está em um clube.');
    if (isOnline(t.uid)) toUser(t.uid, 'club:invited', { id: c.id, name: c.name, from: u.name });
    else addInfo(t.uid, u.name + ' te convidou para o clube ' + c.name + ' (código ' + c.id + ').');
    ack({ ok: true, name: t.name });
  });
  on('club:kick', (d, ack, u) => {
    const c = ownClub(u), t = byId(str(d.id, 16));
    if (!t || t === u || !c.members.includes(t.uid)) fail('Membro não encontrado.');
    c.members = c.members.filter(m => m !== t.uid);
    addInfo(t.uid, 'Você foi removido do clube ' + c.name + '.');
    done(ack, c);
  });
  on('club:rename', (d, ack, u) => {
    const c = ownClub(u), name = str(d.name, 18);
    checkClubName(name, c);
    c.name = name;
    done(ack, c);
  });
  on('club:leave', (d, ack, u) => {
    const c = myClub(u);
    if (c.owner === u.uid) fail('O líder precisa desfazer o clube.');
    c.members = c.members.filter(m => m !== u.uid);
    done(ack, null);
  });
  on('club:disband', (d, ack, u) => {
    delete db.clubs[ownClub(u).id];
    done(ack, null);
  });

  socket.on('disconnect', () => { leaveRoom(socket); detach(socket); });
});

server.listen(PORT, () => console.log('Naruto Shinobi Ultimate rodando na porta ' + PORT));

// Servidor de duelos por código — Naruto Shinobi Ultimate
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 25000,
  maxHttpBufferSize: 1e5,
});

// CORS para /health (o jogo acorda o servidor do Render com isso)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
app.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size }));
// Os arquivos do jogo ficam na raiz do repositório (index.html, ícones, manifest, service-worker).
// Arquivos do servidor ficam bloqueados para ninguém baixar.
const BLOQUEADOS = /^\/(server\.js|package(-lock)?\.json|node_modules|\.git|readme\.md)/i;
app.use((req, res, next) => (BLOQUEADOS.test(req.path) ? res.status(404).end() : next()));
app.use(express.static(path.join(__dirname, 'public'))); // caso o jogo esteja numa pasta public/
app.use(express.static(__dirname, { dotfiles: 'ignore' }));
app.get('/', (req, res) => {
  // Só chega aqui se o index.html não foi encontrado: mostra o que o servidor enxerga.
  let lista = [];
  try { lista = require('fs').readdirSync(__dirname); } catch (_) {}
  res.status(404).type('text/plain').send('index.html nao encontrado em ' + __dirname + '\nArquivos vistos: ' + lista.join(', '));
});

/** code -> { code, players:[socketId], fighters:[f0,f1], turn:0|1, started, ended, created } */
const rooms = new Map();

function makeCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    if (!rooms.has(c)) return c;
  }
  return null;
}

// Aceita só valores simples (número, booleano, texto curto): evita lixo e payloads gigantes.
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
    if (notify && !room.ended) other.emit('opponent_left');
  }
}

io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.joinTries = 0;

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
    if (!room || room.players.length < 2 || room.started) return reply({ ok: false, error: 'Sala indisponível.' });
    const idx = room.players.indexOf(socket.id);
    if (idx < 0) return reply({ ok: false });
    const f = clean(data && data.fighter);
    if (typeof f.name !== 'string' || !(f.hp > 0) || !(f.maxHp > 0)) return reply({ ok: false, error: 'Ninja inválido.' });
    room.fighters[idx] = f;
    reply({ ok: true });
    if (room.fighters[0] && room.fighters[1]) {
      room.started = true;
      room.turn = 0;
      room.players.forEach((sid, i) => {
        io.to(sid).emit('start', { fighters: room.fighters, idx: i });
      });
    }
  });

  socket.on('action', (data) => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.started || room.ended || !data) return;
    const idx = room.players.indexOf(socket.id);
    if (idx !== room.turn) return; // não é a sua vez
    if (!Array.isArray(data.f) || data.f.length !== 2) return;
    const ended = data.ended === true;
    const cur = data.cur;
    if (!ended && cur !== (idx === 0 ? 2 : 1)) return; // o turno tem que passar pro outro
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
      logs,
      ended,
      winner,
    };
    if (ended) {
      room.ended = true;
      setTimeout(() => rooms.delete(room.code), 60000);
    } else {
      room.turn = cur - 1;
    }
    socket.to(room.code).emit('state', payload);
  });

  socket.on('leave_room', () => leave(socket, true));
  socket.on('disconnect', () => leave(socket, true));
});

// Limpa salas esquecidas (3 horas)
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) if (now - r.created > 3 * 3600 * 1000) rooms.delete(code);
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log('Servidor de duelos na porta ' + PORT));

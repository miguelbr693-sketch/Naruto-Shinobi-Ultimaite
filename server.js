// Servidor do jogo: hospeda os arquivos, faz multiplayer (Socket.IO) e guarda o ranking.
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const SCORES_FILE = path.join(__dirname, "data", "scores.json");
const MAX_PLAYERS_PER_ROOM = 8;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json({ limit: "10kb" }));

// ---------- 1) HOSPEDAGEM: serve tudo da pasta /public ----------
app.use(express.static(path.join(__dirname, "public")));

// ---------- 2) RANKING ----------
function loadScores() {
  try {
    return JSON.parse(fs.readFileSync(SCORES_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveScores(scores) {
  fs.mkdirSync(path.dirname(SCORES_FILE), { recursive: true });
  fs.writeFileSync(SCORES_FILE, JSON.stringify(scores, null, 2));
}

// GET /api/scores -> top 10
app.get("/api/scores", (req, res) => {
  const top = loadScores()
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  res.json(top);
});

// POST /api/scores  { "name": "Fulano", "score": 123 }
app.post("/api/scores", (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 20);
  const score = Number(req.body.score);
  if (!name || !Number.isFinite(score)) {
    return res.status(400).json({ error: "Envie name (texto) e score (número)." });
  }
  const scores = loadScores();
  scores.push({ name, score, date: new Date().toISOString() });
  // guarda só os 100 melhores
  scores.sort((a, b) => b.score - a.score);
  saveScores(scores.slice(0, 100));
  res.status(201).json({ ok: true });
});

// ---------- 3) MULTIPLAYER EM TEMPO REAL ----------
// rooms[sala] = { jogadorId: { id, name, x, y, ...qualquer dado do seu jogo } }
const rooms = {};

io.on("connection", (socket) => {
  let currentRoom = null;

  // Cliente entra numa sala: socket.emit("join", { room: "sala1", name: "Fulano" })
  socket.on("join", ({ room = "geral", name = "Jogador" } = {}) => {
    room = String(room).slice(0, 30);
    name = String(name).slice(0, 20);

    if (!rooms[room]) rooms[room] = {};
    if (Object.keys(rooms[room]).length >= MAX_PLAYERS_PER_ROOM) {
      socket.emit("room-full", room);
      return;
    }

    currentRoom = room;
    socket.join(room);
    rooms[room][socket.id] = { id: socket.id, name };

    // manda para quem entrou a lista de quem já está na sala
    socket.emit("joined", { id: socket.id, players: rooms[room] });
    // avisa os outros
    socket.to(room).emit("player-joined", rooms[room][socket.id]);
  });

  // Cliente manda o próprio estado (posição, ação etc.): socket.emit("state", { x, y })
  socket.on("state", (state) => {
    if (!currentRoom || !rooms[currentRoom] || !rooms[currentRoom][socket.id]) return;
    if (typeof state !== "object" || state === null) return;
    Object.assign(rooms[currentRoom][socket.id], state, { id: socket.id });
    // repassa para os outros jogadores da sala
    socket.to(currentRoom).volatile.emit("state", { id: socket.id, ...state });
  });

  // Evento genérico (tiro, chat, etc.): socket.emit("event", { type: "tiro", ... })
  socket.on("event", (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit("event", { from: socket.id, data });
  });

  socket.on("disconnect", () => {
    if (currentRoom && rooms[currentRoom]) {
      delete rooms[currentRoom][socket.id];
      socket.to(currentRoom).emit("player-left", socket.id);
      if (Object.keys(rooms[currentRoom]).length === 0) delete rooms[currentRoom];
    }
  });
});

server.listen(PORT, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});

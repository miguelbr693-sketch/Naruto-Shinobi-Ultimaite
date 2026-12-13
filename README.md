# Servidor do Jogo

Servidor Node.js que faz três coisas:

1. **Hospeda o jogo**: tudo que estiver na pasta `public/` fica acessível no navegador.
2. **Multiplayer em tempo real** (Socket.IO): salas com até 8 jogadores.
3. **Ranking**: guarda as melhores pontuações em `data/scores.json`.

## Como usar

1. Instale o [Node.js](https://nodejs.org) (versão 18 ou mais nova).
2. Coloque os arquivos do seu jogo dentro da pasta `public/` (o arquivo principal precisa se chamar `index.html`).
3. No terminal, dentro desta pasta:

```bash
npm install
npm start
```

4. Abra http://localhost:3000

## Como ligar o seu jogo ao servidor

No `index.html` do seu jogo, adicione antes do seu script:

```html
<script src="/socket.io/socket.io.js"></script>
```

### Multiplayer

```js
const socket = io();

// entrar numa sala
socket.emit("join", { room: "geral", name: "Fulano" });

// quem já está na sala (inclui você)
socket.on("joined", ({ id, players }) => { /* ... */ });

// alguém entrou / saiu
socket.on("player-joined", (player) => { /* ... */ });
socket.on("player-left", (id) => { /* ... */ });

// enviar seu estado (posição, vida, o que quiser)
socket.emit("state", { x: 100, y: 200 });

// receber o estado dos outros
socket.on("state", (s) => { /* s.id, s.x, s.y ... */ });

// eventos avulsos (tiro, chat...)
socket.emit("event", { tipo: "tiro", x: 10, y: 20 });
socket.on("event", ({ from, data }) => { /* ... */ });
```

### Ranking

```js
// salvar
fetch("/api/scores", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Fulano", score: 1234 }),
});

// ler o top 10
const top = await (await fetch("/api/scores")).json();
```

## Colocar na internet

O GitHub Pages **não roda Node.js**, então o repositório serve para guardar o código e você hospeda o servidor em outro lugar. Opções com plano grátis:

- **Render** (render.com): crie um "Web Service" ligado ao seu repositório. Build command: `npm install`. Start command: `npm start`.
- **Railway** (railway.app) ou **Fly.io**: funcionam de forma parecida.

Observação: em planos grátis o disco costuma ser apagado quando o servidor reinicia, então o ranking em `data/scores.json` pode ser perdido. Para um ranking permanente, depois dá para trocar por um banco de dados (ex.: SQLite com disco persistente, ou um banco grátis na nuvem).

## Estrutura

```
server.js        # o servidor
package.json
public/          # seu jogo vai aqui
  index.html     # exemplo (substitua pelo seu)
data/            # criada automaticamente (ranking)
```

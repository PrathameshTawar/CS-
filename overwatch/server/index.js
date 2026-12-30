// server/index.js — OVERWATCH multiplayer server: HTTP health check + a
// WebSocket endpoint, rooms, and the fixed-rate tick loop.
//
//   PORT  (default 8787)        listen port
//   HOST  (default 0.0.0.0)     listen address
//   SEED  (default 0x5eed1234)  map seed; clients must load the same map
//
// Run: `npm run server` from overwatch/, then open the game with
// `?server=ws://<host>:8787` (and optionally `&room=<name>&name=<you>`).

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { buildColliders } from '../shared/map.js';
import {
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  SNAPSHOT_EVERY,
  TICK_RATE,
  cleanLabel,
  decode,
  encode,
} from '../shared/protocol.js';
import { Room } from './room.js';

const MAX_ROOMS = 64;
const MAX_MESSAGES_PER_SECOND = 120; // inputs arrive ~30/s; pings ~1/s
const HELLO_TIMEOUT_MS = 10000; // generous: a client may hitch while loading

export async function startServer({ port = 8787, host = '0.0.0.0', seed = 0x5eed1234, rules = {}, log = console.log } = {}) {
  seed >>>= 0;
  const plazaColliders = await buildColliders(seed, 'plaza');
  const { ARENA } = await import('../shared/maps/arena.js');
  const rooms = new Map();
  const clients = new Set(); // { ws, room, player }

  const http = createServer((req, res) => {
    // health check for hosting platforms
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, rooms: rooms.size, players: clients.size }));
  });
  const wss = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES });

  const send = (ws, msg) => {
    if (ws.readyState === ws.OPEN) ws.send(encode(msg));
  };
  const reject = (client, code, message) => {
    if (client.rejected) return;
    client.rejected = true;
    send(client.ws, { t: 'error', code, message });
    client.ws.close(1008, code);
  };

  wss.on('connection', (ws) => {
    const client = { ws, room: null, player: null, window: 0, count: 0, rejected: false };
    clients.add(client);
    const helloTimer = setTimeout(() => !client.player && reject(client, 'timeout', 'no hello'), HELLO_TIMEOUT_MS);

    ws.on('message', (data, isBinary) => {
      if (client.rejected) return;
      // flood guard
      const now = Date.now();
      if (now - client.window >= 1000) {
        client.window = now;
        client.count = 0;
      }
      if (++client.count > MAX_MESSAGES_PER_SECOND) return reject(client, 'flood', 'too many messages');

      const msg = isBinary ? null : decode(data.toString());
      if (!msg) return reject(client, 'bad-message', 'malformed message');

      if (!client.player) {
        if (msg.t !== 'hello') return reject(client, 'bad-message', 'expected hello');
        if (msg.v !== PROTOCOL_VERSION) return reject(client, 'version', `server speaks protocol ${PROTOCOL_VERSION}`);
        const roomName = cleanLabel(msg.room, 'public', 24);
        let room = rooms.get(roomName);
        if (!room) {
          if (rooms.size >= MAX_ROOMS) return reject(client, 'busy', 'server is full');
          // the hello that creates a room picks its mode and map
          // team rooms default to arena; dm rooms default to plaza (unless requested)
          const mode = msg.mode === 'dm' ? 'dm' : 'teams';
          const requestedMap = msg.map ? cleanLabel(msg.map, 'arena', 16) : (mode === 'teams' ? 'arena' : 'plaza');
          const map = requestedMap === 'plaza' ? 'plaza' : 'arena';
          const colliders = map === 'arena' ? ARENA.boxes : plazaColliders;
          const mapData = map === 'arena' ? ARENA : null;
          room = new Room(roomName, colliders, { seed, map, mapData, mode, rules });
          rooms.set(roomName, room);
        }
        const player = room.join(cleanLabel(msg.name, 'player', 16));
        if (!player) return reject(client, 'room-full', `room "${roomName}" is full`);
        clearTimeout(helloTimer);
        client.room = room;
        client.player = player;
        send(ws, { t: 'welcome', id: player.id, seed, map: room.map, room: roomName, tick: room.tick });
        log(`[join] ${player.name}#${player.id} -> ${roomName} [${room.mode}/${room.map}] (${room.size} players)`);
        return;
      }

      if (msg.t === 'input') {
        if (!client.room.receiveInputs(client.player.id, msg.i, msg.f, msg.r)) reject(client, 'bad-input', 'malformed input');
      } else if (msg.t === 'ping') {
        send(ws, { t: 'pong', c: msg.c });
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clients.delete(client);
      const { room, player } = client;
      if (!room || !player) return;
      room.leave(player.id);
      log(`[leave] ${player.name}#${player.id} <- ${room.name} (${room.size} players)`);
      if (room.size === 0) rooms.delete(room.name);
    });
    ws.on('error', () => ws.terminate());
  });

  // Fixed-rate tick loop: run however many ticks are due, catch up at most
  // a quarter second after a stall.
  const tickMs = 1000 / TICK_RATE;
  let last = performance.now();
  let acc = 0;
  const loop = setInterval(() => {
    const now = performance.now();
    acc = Math.min(acc + now - last, 250);
    last = now;
    while (acc >= tickMs) {
      acc -= tickMs;
      for (const room of rooms.values()) room.step();
      for (const c of clients) {
        if (c.player && c.room.tick % SNAPSHOT_EVERY === 0) send(c.ws, c.room.snapshotFor(c.player.id));
      }
    }
  }, 2);

  await new Promise((resolve) => http.listen(port, host, resolve));
  const address = http.address();
  log(`[server] protocol ${PROTOCOL_VERSION}, seed ${seed}, ${plazaColliders.length} colliders, ws://${host}:${address.port}`);

  return {
    port: address.port,
    rooms,
    close: () =>
      new Promise((resolve) => {
        clearInterval(loop);
        for (const c of clients) c.ws.terminate();
        wss.close(() => http.close(() => resolve()));
      }),
  };
}

// started directly: `node server/index.js`
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer({
    port: Number(process.env.PORT) || 8787,
    host: process.env.HOST || '0.0.0.0',
    seed: Number(process.env.SEED) || 0x5eed1234,
  });
}

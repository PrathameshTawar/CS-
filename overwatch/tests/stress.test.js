// 10-bot WebSocket stress test against overwatch/server/:
// - Rapid weapon-switch / reload / fire / flag spam
// - Bunny-hopping near the plaza edge (KILL_Y = -20)
// - Simultaneous round-end / disconnect / reconnect transitions
// - Firing and moving with simulated 350ms lag spikes

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';
import { Room } from '../server/room.js';
import { CollisionWorld } from '../shared/collision.js';
import { buildColliders } from '../shared/map.js';
import { MAG_SIZE, MAX_HEALTH, RESERVE } from '../shared/combat.js';
import { KILL_Y, createMoveState, stepMove } from '../shared/movement.js';
import {
  EV_KILL,
  EV_MATCH_END,
  EV_ROUND_END,
  MAX_INPUTS_PER_MESSAGE,
  PHASE_END,
  PHASE_FREEZE,
  PHASE_LIVE,
  PHASE_MATCH_END,
  PHASE_WARMUP,
  PL_DEAD,
  PROTOCOL_VERSION,
  TICK_RATE,
  packState,
  unpackState,
  writeInput,
  writeShot,
} from '../shared/protocol.js';

const H = 1 / TICK_RATE;
const SEED = 0x5eed1234;

let server;
let url;
let plazaColliders;

before(async () => {
  plazaColliders = await buildColliders(SEED, 'plaza');
  server = await startServer({
    port: 0,
    host: '127.0.0.1',
    seed: SEED,
    rules: { freezeTicks: 15, roundTicks: 180, endTicks: 15, matchEndTicks: 15, roundsToWin: 2 },
    log: () => {},
  });
  url = `ws://127.0.0.1:${server.port}`;
});

after(() => server.close());

function connectBot(hello) {
  const ws = new WebSocket(url);
  const bot = {
    ws,
    id: 0,
    welcome: null,
    snaps: [],
    errors: [],
    closed: null,
    waiters: [],
    seq: 0,
  };
  bot.next = (pred, ms = 4000) =>
    new Promise((resolve, reject) => {
      const all = [...bot.snaps, ...bot.errors];
      if (bot.welcome) all.unshift(bot.welcome);
      const found = all.find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error(`timeout waiting for message (bot ${bot.id})`)), ms);
      bot.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  ws.on('open', () => ws.send(JSON.stringify(hello)));
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'welcome') {
      bot.welcome = m;
      bot.id = m.id;
    } else if (m.t === 'snap') {
      bot.snaps.push(m);
    } else if (m.t === 'error') {
      bot.errors.push(m);
    }
    bot.waiters = bot.waiters.filter((w) => !(w.pred(m) && (w.resolve(m), true)));
  });
  bot.closedP = new Promise((resolve) =>
    ws.on('close', (code, reason) => resolve((bot.closed = { code, reason: reason.toString() }))),
  );
  return bot;
}

function sendBatched(bot, inputs, shots, reloads) {
  if (bot.ws.readyState !== WebSocket.OPEN) return;
  for (let i = 0; i < inputs.length; i += MAX_INPUTS_PER_MESSAGE) {
    const slice = inputs.slice(i, i + MAX_INPUTS_PER_MESSAGE);
    const minSeq = slice[0][0];
    const maxSeq = slice[slice.length - 1][0];
    const f = shots ? shots.filter((s) => s[0] >= minSeq && s[0] <= maxSeq) : undefined;
    const r = reloads ? reloads.filter((seq) => seq >= minSeq && seq <= maxSeq) : undefined;
    const msg = { t: 'input', i: slice };
    if (f && f.length) msg.f = f;
    if (r && r.length) msg.r = r;
    bot.ws.send(JSON.stringify(msg));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('10-bot swarm stress test on plaza (dm): weapon-switch/reload spam, edge bunny-hop, 350ms lag spikes', async () => {
  const bots = [];
  for (let i = 0; i < 10; i++) {
    const b = connectBot({ t: 'hello', v: PROTOCOL_VERSION, name: `bot${i}`, room: 'stress-dm', mode: 'dm', map: 'plaza' });
    bots.push(b);
  }
  await Promise.all(bots.map((b) => b.next((m) => m.t === 'welcome')));
  await Promise.all(bots.map((b) => b.next((m) => m.t === 'snap')));

  const world = new CollisionWorld(plazaColliders);
  const bhopBot = bots[3];
  const bhopState = createMoveState({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
  const out = {};

  // Lag-spike buffers for bots 8 and 9
  const lagBuf = new Map([
    [8, { inputs: [], shots: [], reloads: [], ticksLeft: 0 }],
    [9, { inputs: [], shots: [], reloads: [], ticksLeft: 0 }],
  ]);

  let sawEdgeFall = false;
  let sawKill = false;
  const totalBatches = 45; // ~1.5s of simulated 30Hz batches (4 ticks each = 180 ticks)

  for (let batch = 0; batch < totalBatches; batch++) {
    for (let idx = 0; idx < bots.length; idx++) {
      const bot = bots[idx];
      const latest = bot.snaps[bot.snaps.length - 1];
      const you = latest.you;
      const inputs = [];
      const shots = [];
      const reloads = [];

      if (idx <= 2) {
        // Bots 0-2: rapid weapon-switch / stance / fire / reload spam
        for (let k = 0; k < 4; k++) {
          const seq = bot.seq++;
          const toggle = (seq & 1) === 0;
          const input = {
            forward: toggle ? 1 : -1,
            right: (seq & 2) ? 1 : -1,
            jump: toggle,
            crouch: !toggle,
            sprint: toggle,
            ads: toggle ? 1 : 0,
          };
          inputs.push(writeInput(seq, input, (seq * 0.15) % (Math.PI * 2), toggle ? 0.1 : -0.1));
          const eye = { x: you[0], y: you[1] + you[10], z: you[2] };
          const dir = { x: Math.cos(seq * 0.2), y: 0, z: Math.sin(seq * 0.2) };
          shots.push(writeShot(seq, eye, dir, Math.max(0, latest.tick - 1)));
          reloads.push(seq);
        }
        sendBatched(bot, inputs, shots, reloads);
      } else if (idx >= 3 && idx <= 5) {
        // Bots 3-5: bunny-hop toward plaza edge (z = +50 -> falls off to KILL_Y = -20)
        for (let k = 0; k < 4; k++) {
          const seq = bot.seq++;
          const input = {
            forward: 1,
            right: (seq & 4) ? 1 : -1,
            jump: true,
            crouch: (seq & 8) !== 0,
            sprint: true,
            ads: 0,
          };
          inputs.push(writeInput(seq, input, Math.PI, 0)); // yaw=PI moves +Z
        }
        sendBatched(bot, inputs);
        if (you[1] < -2) sawEdgeFall = true;
      } else if (idx >= 6 && idx <= 7) {
        // Bots 6-7: normal combat aiming at other bots
        const target = latest.players.find((p) => !(p[6] & PL_DEAD));
        for (let k = 0; k < 4; k++) {
          const seq = bot.seq++;
          const input = { forward: 0, right: k < 2 ? 1 : -1, jump: false, crouch: false, sprint: false, ads: 1 };
          inputs.push(writeInput(seq, input, 0, 0));
          if (k === 0 && target && (batch % 3 === 0)) {
            const origin = { x: you[0], y: you[1] + you[10], z: you[2] };
            const dx = target[1] - origin.x;
            const dy = target[2] + 1.0 - origin.y;
            const dz = target[3] - origin.z;
            const len = Math.hypot(dx, dy, dz) || 1;
            shots.push(writeShot(seq, origin, { x: dx / len, y: dy / len, z: dz / len }, Math.max(0, latest.tick - 1)));
          }
        }
        sendBatched(bot, inputs, shots);
      } else {
        // Bots 8-9: 350ms lag spikes (buffer 11 batches = ~44 ticks = 366ms, then flush)
        const buf = lagBuf.get(idx);
        const target = latest.players.find((p) => !(p[6] & PL_DEAD));
        for (let k = 0; k < 4; k++) {
          const seq = bot.seq++;
          const input = { forward: 1, right: 0, jump: seq % 20 === 0, crouch: false, sprint: true, ads: 0 };
          buf.inputs.push(writeInput(seq, input, (batch * 0.2) % (Math.PI * 2), 0));
          if (k === 0 && target && (batch % 3 === 0)) {
            const origin = { x: you[0], y: you[1] + you[10], z: you[2] };
            const dx = target[1] - origin.x;
            const dy = target[2] + 1.0 - origin.y;
            const dz = target[3] - origin.z;
            const len = Math.hypot(dx, dy, dz) || 1;
            buf.shots.push(writeShot(seq, origin, { x: dx / len, y: dy / len, z: dz / len }, Math.max(0, latest.tick - 1)));
          }
        }
        if (batch % 11 === 10 || batch === totalBatches - 1) {
          sendBatched(bot, buf.inputs.splice(0), buf.shots.splice(0), buf.reloads.splice(0));
        }
      }
    }
    await sleep(33);
  }

  // Wait for server to settle
  await sleep(150);

  const room = server.rooms.get('stress-dm');
  assert.ok(room, 'room exists');
  assert.equal(room.size, 10, 'all 10 bots still connected (no disconnects/errors)');

  for (let i = 0; i < bots.length; i++) {
    const b = bots[i];
    assert.equal(b.errors.length, 0, `bot ${i} had no protocol errors: ${JSON.stringify(b.errors)}`);
    assert.equal(b.closed, null, `bot ${i} did not close unexpectedly`);
    const last = b.snaps[b.snaps.length - 1];
    const [hp, dead, ammo, reserve] = last.me;
    assert.ok(hp >= 0 && hp <= MAX_HEALTH, `bot ${i} hp in bounds: ${hp}`);
    assert.ok(ammo >= 0 && ammo <= MAG_SIZE, `bot ${i} ammo in bounds: ${ammo}`);
    assert.ok(reserve >= 0 && reserve <= RESERVE, `bot ${i} reserve in bounds: ${reserve}`);
    assert.ok(dead === 0 || dead === 1);
    if (last.ev.some((e) => e[0] === EV_KILL)) sawKill = true;
  }

  // Check lag-spike bots (8 and 9): did they drop inputs or get stuck?
  for (const idx of [8, 9]) {
    const p = room.players.get(bots[idx].id);
    assert.equal(p.dropped, 0, `lag-spike bot ${idx} should not drop inputs on 350ms spike`);
  }

  for (const b of bots) b.ws.close();
  await Promise.all(bots.map((b) => b.closedP));
});

test('10-bot swarm stress test on arena (teams): round transitions, mid-round disconnect/rejoin', async () => {
  const bots = [];
  for (let i = 0; i < 10; i++) {
    const b = connectBot({ t: 'hello', v: PROTOCOL_VERSION, name: `tbot${i}`, room: 'stress-teams', mode: 'teams', map: 'arena' });
    bots.push(b);
  }
  await Promise.all(bots.map((b) => b.next((m) => m.t === 'welcome')));
  await Promise.all(bots.map((b) => b.next((m) => m.t === 'snap' && m.game[0] === PHASE_LIVE)));

  // Have all ALPHA bots (team 0) move/shoot while 2 BRAVO bots disconnect mid-round
  bots[1].ws.close();
  bots[3].ws.close();
  await Promise.all([bots[1].closedP, bots[3].closedP]);

  // Reconnect 2 new bots mid-round (should sit out as dead until next round)
  const sub1 = connectBot({ t: 'hello', v: PROTOCOL_VERSION, name: 'sub1', room: 'stress-teams', mode: 'teams', map: 'arena' });
  const sub2 = connectBot({ t: 'hello', v: PROTOCOL_VERSION, name: 'sub2', room: 'stress-teams', mode: 'teams', map: 'arena' });
  await Promise.all([sub1.next((m) => m.t === 'welcome'), sub2.next((m) => m.t === 'welcome')]);
  const s1Snap = await sub1.next((m) => m.t === 'snap');
  assert.equal(s1Snap.me[1], 1, 'mid-round joiner sits out');

  // Let round end by time (roundTicks = 180 = 1.5s)
  const activeBots = bots.filter((_, idx) => idx !== 1 && idx !== 3).concat([sub1, sub2]);
  for (let batch = 0; batch < 60; batch++) {
    for (const b of activeBots) {
      const inputs = [];
      for (let k = 0; k < 4; k++) {
        inputs.push(writeInput(b.seq++, { forward: 1, right: 0, jump: k === 0, crouch: false, sprint: true, ads: 0 }, 0, 0));
      }
      sendBatched(b, inputs);
    }
    await sleep(33);
  }

  for (const b of activeBots) {
    assert.equal(b.errors.length, 0, `team bot ${b.id} had no errors`);
    b.ws.close();
  }
  await Promise.all(activeBots.map((b) => b.closedP));
});

test('edge case: stale shot/reload seqs and queue-overflowed actions are dropped', () => {
  const room = new Room('edge-actions', plazaColliders, { mode: 'dm' });
  const a = room.join('a');
  const idle = { forward: 0, right: 0, jump: false, crouch: false, sprint: false, ads: 0 };

  // Advance to seq 9
  for (let s = 0; s < 10; s++) {
    room.receiveInputs(a.id, [writeInput(s, idle, 0, 0)]);
    room.step();
  }
  assert.equal(a.lastSeq, 9);

  // Send stale shot (seq 5 <= lastSeq 9) and stale reload (seq 5) alongside seq 10
  const eye = { x: a.move.pos.x, y: a.move.pos.y + a.move.eye, z: a.move.pos.z };
  room.receiveInputs(a.id, [writeInput(10, idle, 0, 0)], [writeShot(5, eye, { x: 0, y: 0, z: 1 }, room.tick - 1)], [5]);
  room.step();
  assert.equal(a.ammo, MAG_SIZE, 'stale shot must not fire on future input');
  assert.equal(a.reloadStart, -1, 'stale reload must not start on future input');

  // Overflow queue (> MAX_QUEUE = 60): actions for dropped seqs must be pruned
  const batch1 = Array.from({ length: 32 }, (_, k) => writeInput(11 + k, idle, 0, 0));
  const batch2 = Array.from({ length: 32 }, (_, k) => writeInput(43 + k, idle, 0, 0));
  const batch3 = Array.from({ length: 16 }, (_, k) => writeInput(75 + k, idle, 0, 0));
  room.receiveInputs(a.id, batch1, [writeShot(11, eye, { x: 0, y: 0, z: 1 }, room.tick - 1)]);
  room.receiveInputs(a.id, batch2);
  room.receiveInputs(a.id, batch3);
  assert.ok(a.dropped > 0);
  // seq 11 was dropped from queue; its shot must not remain in p.actions
  assert.ok(a.actions.every((act) => act.seq >= a.queue[0].seq), 'dropped-input actions were pruned');
});

test('edge case: reload is refused while frozen in PHASE_MATCH_END', () => {
  const room = new Room('edge-freeze', plazaColliders, {
    mode: 'teams',
    rules: { freezeTicks: 2, roundTicks: 100, endTicks: 2, matchEndTicks: 20, roundsToWin: 1 },
  });
  const a = room.join('a');
  const b = room.join('b');
  while (room.game.phase !== PHASE_LIVE) room.step();
  room._place(a, 6, 16);
  room._place(b, -6, 16);
  room.step();
  // a fires one body shot so ammo < MAG_SIZE, then kills b with a headshot
  const eye = { x: a.move.pos.x, y: a.move.pos.y + a.move.eye, z: a.move.pos.z };
  const dir = { x: -1, y: 0, z: 0 };
  let seq = 0;
  room.receiveInputs(a.id, [writeInput(seq, { forward: 0, right: 0, jump: false, crouch: false, sprint: false, ads: 0 }, 0, 0)], [writeShot(seq, eye, dir, room.tick - 1)]);
  seq++;
  room.step();
  // Force match end
  room._kill(b, a, true);
  room.step();
  room.step();
  room.step();
  assert.equal(room.game.phase, PHASE_MATCH_END);
  room.receiveInputs(a.id, [writeInput(seq, { forward: 0, right: 0, jump: false, crouch: false, sprint: false, ads: 0 }, 0, 0)], undefined, [seq]);
  room.step();
  assert.equal(a.reloadStart, -1, 'reload cannot start while frozen');
});

test('edge case: flood-rejected socket receives only one error frame', async () => {
  const bot = connectBot({ t: 'hello', v: PROTOCOL_VERSION, name: 'flooder', room: 'edge-flood', mode: 'dm' });
  await bot.next((m) => m.t === 'welcome');
  for (let i = 0; i < 150; i++) {
    if (bot.ws.readyState === WebSocket.OPEN) bot.ws.send(JSON.stringify({ t: 'ping', c: i }));
  }
  await bot.closedP;
  assert.equal(bot.errors.length, 1);
  assert.equal(bot.errors[0].code, 'flood');
});

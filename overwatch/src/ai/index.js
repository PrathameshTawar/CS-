// ai/index.js — enemy soldiers.
//
// Procedural skinned humanoids (THREE.Skeleton + SkinnedMesh, no art assets)
// with a small cover AI: each soldier advances to a deterministic cover point,
// holds, and fires aimed bursts at the player when line of sight is clear.
// Soldiers register a dynamic 'flesh' hitbox with physics so player rounds hit
// them, and emit damage:dealt / actor:death for the HUD, FX and audio.
//
// Skinning: geometry is authored in rest pose (module TEMPLATE). Every soldier
// gets its OWN cloned bones so animations are independent. The mesh binds with
// an identity bind matrix inside an identity root group; bone inverses are
// computed from rest pose, and the OUTER group carries position + yaw — so the
// outer transform never disturbs the skinning math.
//
// Determinism: all randomness comes from a seeded rng fork. In shot mode the
// system freezes (soldiers hold their spawn pose, nothing fires), so headless
// captures stay bit-identical.

import * as THREE from 'three';
import { createSoldier, poseSoldier } from '../characters/soldier.js';
import { lockPointer } from '../core/input.js';

// Difficulty scales reaction time, damage and enemies per wave.
// Normal matches the original single-player numbers.
export const DIFFICULTY_PRESETS = {
  easy: { reaction: 1.5, damage: 0.65, count: 4 },
  normal: { reaction: 1.0, damage: 1.0, count: 6 },
  hard: { reaction: 0.65, damage: 1.35, count: 8 },
};
const SOLDIER_COUNT = 6;
const BURST_MIN = 3;
const BURST_MAX = 6;
const ROUND_INTERVAL = 0.085;
const PAUSE_MIN = 0.7;
const PAUSE_MAX = 1.5;
const MAX_RANGE = 55;
const MOVE_SPEED = 3.2;
const HP = 100;
const REACTION = 0.6;    // s between seeing the player and the first round
const SPAWN_GRACE = 3;   // s of held fire after the player (re)spawns
const INTERMISSION = 3.5; // s between clearing a wave and the next wave
const POINTS_KILL = 100;
const POINTS_HEADSHOT = 150;
const POINTS_WAVE_CLEAR = 250;

// Deterministic cover points around the plaza (near benches, curbs, fountain).
const COVER_POINTS = [
  { x: 0, z: -6.5 }, // behind the fountain
  { x: 8.5, z: 8.5 }, { x: -8.5, z: 8.5 }, { x: 8.5, z: -8.5 }, { x: -8.5, z: -8.5 },
  { x: 17, z: 0 }, { x: -17, z: 0 }, { x: 0, z: 17 }, { x: 0, z: -17 },
  { x: 24, z: 24 }, { x: -24, z: 24 }, { x: 24, z: -24 }, { x: -24, z: -24 },
  { x: 27, z: 0 }, { x: -27, z: 0 }, { x: 0, z: 27 }, { x: 0, z: -27 },
];

// Deterministic spawn candidates (open plaza ring; verified against physics).
const SPAWN_CANDIDATES = [
  { x: 0, z: 12 }, { x: 8.5, z: 8.5 }, { x: 12, z: 0 }, { x: 8.5, z: -8.5 },
  { x: 0, z: -12 }, { x: -8.5, z: -8.5 }, { x: -12, z: 0 }, { x: -8.5, z: 8.5 },
  { x: 16, z: 16 }, { x: -16, z: 16 }, { x: 16, z: -16 }, { x: -16, z: -16 },
  { x: 20, z: 0 }, { x: 0, z: -20 }, { x: -20, z: 0 }, { x: 0, z: 20 },
];

const ARENA_SPAWNS = [
  { x: -14, z: -27 }, { x: -6, z: -28 }, { x: 0, z: -28 }, { x: 6, z: -28 }, { x: 14, z: -27 },
  { x: -14, z: -20 }, { x: 0, z: -18 }, { x: 14, z: -18 },
];

const ARENA_COVER = [
  { x: -18, z: -14 }, { x: -10, z: -5 }, { x: -14, z: 0 }, { x: -18, z: 12 },
  { x: 0, z: -4 }, { x: -4, z: -6 }, { x: 4, z: -6 }, { x: 0, z: 4 },
  { x: 17, z: -5 }, { x: 10, z: -16 }, { x: 17, z: 5 }, { x: 10, z: 16 },
];


export class AiSystem {
  static id = 'ai';
  static deps = ['physics', 'player', 'render'];

  init(ctx) {
    this.ctx = ctx;
    this.physics = ctx.get('physics');
    this.scene = ctx.scene;
    this.rng = ctx.rng.fork(0xa11ce);
    this.soldiers = [];
    this._subs = [];
    this._grace = SPAWN_GRACE;
    this.wave = 1;
    this.score = 0;
    this.kills = 0;
    this._intermissionT = 0;
    this._bannerT = 0;
    this._hud = null;
    this._banner = null;
    this._lastHudText = '';
    this._gameOver = false;
    this._gameOverEl = null;
    this._diff = DIFFICULTY_PRESETS[ctx.config.difficulty] || DIFFICULTY_PRESETS.easy;

    const materials = ctx.get('materials');
    const tint = this.rng.pick([0x525a3c, 0x5a5240, 0x4a4a3e, 0x3f4634, 0x55472f, 0x4b4f43]);
    this._mats = [
      materials.make('fabric', { tint, variant: 1, repeat: 1, size: 512 }),
      materials.make('fabric', { tint: 0xd9a97c, variant: 2, repeat: 1, size: 512 }),
      materials.make('paintedMetal', { tint: 0x2c2f33, variant: 2, repeat: 1, size: 512 }),
    ];

    // shared scratch (no per-frame allocation)
    this._camPos = new THREE.Vector3();
    this._dir = new THREE.Vector3();
    this._end = new THREE.Vector3();

    this._spawnSoldiers();
    this._wire();
    if (!ctx.config.shot) this._buildHud();
  }

  _spawnSoldiers() {
    const half = { x: 0.35, y: 0.9, z: 0.35 };
    const isArena = this.ctx.config.map === 'arena';
    const baseCands = isArena ? ARENA_SPAWNS : SPAWN_CANDIDATES;
    let cands = baseCands;
    let waveRng = null;
    if (this.wave > 1) {
      waveRng = this.rng.fork(0x7a7e + this.wave * 997);
      cands = baseCands.slice();
      for (let i = cands.length - 1; i > 0; i--) {
        const j = Math.floor(waveRng.nextFloat() * (i + 1));
        const tmp = cands[i];
        cands[i] = cands[j];
        cands[j] = tmp;
      }
    }
    const count = this._diff?.count || SOLDIER_COUNT;
    let placed = 0;
    for (const cand of cands) {
      if (placed >= count) break;
      // the ground is not at y=0 on every map (the plaza paving tops out at 0.4)
      const down = this.physics.raycastStatic({ x: cand.x, y: 1, z: cand.z }, { x: 0, y: -1, z: 0 }, 2);
      const floor = down.hit ? 1 - down.distance : 0;
      const center = { x: cand.x, y: floor + half.y + 0.01, z: cand.z };
      if (this.physics.overlaps(center, half)) continue; // inside a prop/curb
      if (!isArena && Math.abs(cand.x) < 4.5 && Math.abs(cand.z) < 4.5) continue; // fountain
      this._spawnSoldier(cand.x, cand.z, floor, waveRng);
      placed++;
    }
  }

  _spawnSoldier(x, z, y = 0, waveRng = null) {
    const rng = (waveRng || this.rng).fork(0x50d + this.soldiers.length * 131);
    const covers = this.ctx.config.map === 'arena' ? ARENA_COVER : COVER_POINTS;
    let cover = null;
    if (waveRng) {
      const unclaimed = [];
      for (const c of covers) {
        if (!this._coverUsed(c)) unclaimed.push(c);
      }
      if (unclaimed.length > 0) {
        cover = unclaimed[Math.floor(rng.nextFloat() * unclaimed.length)];
      }
    } else {
      // nearest unclaimed cover point (wave 1 preserves exact initial layout)
      let bestD = Infinity;
      for (const c of covers) {
        const d = (c.x - x) ** 2 + (c.z - z) ** 2;
        if (d < bestD && !this._coverUsed(c)) {
          bestD = d;
          cover = c;
        }
      }
    }
    if (!cover) cover = { x: -x, z: -z };

    const outer = new THREE.Group(); // carries position + yaw
    outer.position.set(x, y, z);
    outer.rotation.y = Math.atan2(-x, -z); // face the plaza
    this.scene.add(outer);

    const { root, mesh, bones, skeleton } = createSoldier(this._mats);
    outer.add(root);
    this._skeleton = skeleton;

    // dynamic flesh hitbox — player rounds hit it via physics.raycast
    const box = {
      min: [x - 0.35, y, z - 0.35],
      max: [x + 0.35, y + 1.8, z + 0.35],
      surface: 'flesh',
      actor: null,
    };
    this.physics.addDynamic(box);

    const soldier = {
      outer,
      root,
      mesh,
      bones,
      skeleton,
      box,
      pos: new THREE.Vector3(x, y, z),
      vel: new THREE.Vector3(),
      hp: HP,
      cover,
      state: 'advance',
      phase: rng.nextFloat() * Math.PI * 2,
      animSpeed: 0,
      fireT: 0,
      burstLeft: 0,
      pauseT: 0,
      advanceT: 0,
      noLosT: 0,
      deathT: 0,
      dead: false,
      eye: new THREE.Vector3(),
      toPlayer: new THREE.Vector3(),
      fwd: new THREE.Vector3(),
      want: new THREE.Vector3(),
      half: { x: 0.35, y: 0.9, z: 0.35 },
      delta: { x: 0, y: 0, z: 0 },
      center: { x: 0, y: 0, z: 0 },
      muzzle: new THREE.Vector3(),
    };
    box.actor = soldier;
    this.soldiers.push(soldier);
    this._applyPose(soldier, 0);
  }

  _coverUsed(c) {
    for (const s of this.soldiers) {
      if (s.cover === c) return true;
    }
    return false;
  }

  _wire() {
    const e = this.ctx.events;
    // player rounds hitting flesh: resolve soldier, apply damage
    this._subs.push(
      e.on('bullet:impact', (p) => {
        if (p.surface !== 'flesh') return;
        const s = this._soldierAt(p.point);
        if (!s || s.dead) return;
        s.hp -= p.damage || 25;
        const killed = s.hp <= 0;
        const headshot = Boolean(p.point && p.point.y > s.pos.y + 1.55);
        e.emit('damage:dealt', {
          target: s,
          amount: p.damage || 25,
          headshot,
          killed,
          point: p.point,
        });
        if (killed) this._kill(s, p.point, p.incident || new THREE.Vector3(0, 1, 0), headshot);
      }),
      // a grenade (single player): damage falls off with distance; walls block it
      e.on('explosion', (p) => {
        for (const s of this.soldiers) {
          if (s.dead) continue;
          const b = s.box;
          const c = { x: (b.min[0] + b.max[0]) / 2, y: (b.min[1] + b.max[1]) / 2, z: (b.min[2] + b.max[2]) / 2 };
          const at = { x: p.point.x, y: p.point.y + 0.3, z: p.point.z };
          const d = Math.hypot(c.x - at.x, c.y - at.y, c.z - at.z);
          const amount = Math.round(p.damage * Math.max(0, 1 - d / p.radius));
          if (amount <= 0) continue;
          const wall = this.physics.raycastStatic(at, { x: (c.x - at.x) / d, y: (c.y - at.y) / d, z: (c.z - at.z) / d }, d);
          if (wall && wall.hit) continue;
          s.hp -= amount;
          const killed = s.hp <= 0;
          e.emit('damage:dealt', { target: s, amount, headshot: false, killed, point: c });
          if (killed) this._kill(s, c, new THREE.Vector3(c.x - at.x, 1, c.z - at.z).normalize(), false);
        }
      }),
      // single player: enemy fire killed us -> game over (falls still respawn)
      e.on('player:died', (p) => {
        if (p && p.cause === 'enemy') this._showGameOver();
      }),
    );
  }

  get gameOver() {
    return this._gameOver;
  }

  _showGameOver() {
    if (this._gameOver) return;
    this._gameOver = true;
    let best = 0;
    try {
      best = Number(localStorage.getItem('ow_best_score')) || 0;
    } catch {
      best = 0;
    }
    if (this.score > best) {
      best = this.score;
      try {
        localStorage.setItem('ow_best_score', String(best));
      } catch {
        // storage unavailable: the score still shows for this run
      }
    }
    if (this._gameOverEl) {
      const out = (k) => this._gameOverEl.querySelector(`[data-over="${k}"]`);
      out('wave').textContent = String(this.wave);
      out('score').textContent = String(this.score);
      out('best').textContent = String(best);
      this._gameOverEl.style.display = 'flex';
    }
    if (document.pointerLockElement) document.exitPointerLock();
  }

  // Play again: back to wave 1 with a fresh player.
  restart() {
    this._gameOver = false;
    if (this._gameOverEl) this._gameOverEl.style.display = 'none';
    this.wave = 1;
    this.score = 0;
    this.kills = 0;
    this._intermissionT = 0;
    this._bannerT = 0;
    for (const s of this.soldiers) {
      this.scene.remove(s.outer);
      if (!s.dead) this.physics.removeDynamic(s.box);
    }
    this.soldiers.length = 0;
    this._spawnSoldiers();
    this._grace = SPAWN_GRACE;
    const p = this.ctx.get('player');
    if (p && p.respawn) p.respawn();
    // fresh deploy gear: default weapons, full ammo, no grenades
    const w = this.ctx.peek('weapons');
    if (w && w.reset) w.reset();
    const g = this.ctx.peek('grenades');
    if (g && g.reset) g.reset();
    if (this.ctx.input && this.ctx.input.clearAds) this.ctx.input.clearAds();
    if (!this.ctx.config.shot) {
      this._showBanner('WAVE 1', 2.0);
      lockPointer(this.ctx.canvas);
    }
    this._updateHud();
  }

  // Main menu from the game-over screen: hide the overlay and show the
  // start menu. The next deploy reloads into a fresh run.
  _mainMenu() {
    if (this._gameOverEl) this._gameOverEl.style.display = 'none';
    const ui = this.ctx.peek('ui');
    const menu = ui && ui.menu;
    if (menu && menu.returnToMainMenu) menu.returnToMainMenu();
  }

  _soldierAt(point) {
    for (const s of this.soldiers) {
      if (s.dead) continue;
      const b = s.box;
      if (
        point.x >= b.min[0] && point.x <= b.max[0] &&
        point.y >= b.min[1] && point.y <= b.max[1] &&
        point.z >= b.min[2] && point.z <= b.max[2]
      ) {
        return s;
      }
    }
    return null;
  }

  _kill(s, point, dir, headshot = false) {
    s.dead = true;
    s.state = 'dead';
    s.deathT = 0;
    this.physics.removeDynamic(s.box);
    this.kills += 1;
    this.score += headshot ? POINTS_HEADSHOT : POINTS_KILL;
    this.ctx.events.emit('actor:death', { actor: s, point, impulse: dir });
    if (this._aliveCount() === 0 && this._intermissionT <= 0) {
      this.score += POINTS_WAVE_CLEAR;
      this._intermissionT = INTERMISSION;
      this._showBanner(`WAVE ${this.wave} CLEARED`, INTERMISSION);
    }
    this._updateHud();
  }

  _aliveCount() {
    let n = 0;
    for (const s of this.soldiers) if (!s.dead) n++;
    return n;
  }

  _nextWave() {
    this.wave += 1;
    for (const s of this.soldiers) {
      this.scene.remove(s.outer);
      if (!s.dead) this.physics.removeDynamic(s.box);
    }
    this.soldiers.length = 0;
    this._spawnSoldiers();
    this._grace = SPAWN_GRACE;
    this.ctx.events.emit('ai:wave', { wave: this.wave, score: this.score });
    this._showBanner(`WAVE ${this.wave}`, 2.0);
    this._updateHud();
  }

  _buildHud() {
    if (typeof document === 'undefined' || !document.body) return;
    const pill = document.createElement('div');
    pill.id = 'ai-wave-hud';
    pill.style.cssText =
      'position:fixed;left:24px;top:20px;z-index:24;pointer-events:none;' +
      'font-family:ui-monospace,Consolas,monospace;font-size:13px;font-weight:700;letter-spacing:.8px;' +
      'color:#e8eef5;background:rgba(12,16,22,0.72);border:1px solid rgba(255,255,255,0.16);' +
      'border-left:3px solid #7fd0ff;border-radius:4px;padding:6px 12px;text-shadow:0 1px 2px #000;';
    document.body.appendChild(pill);
    this._hud = pill;

    const banner = document.createElement('div');
    banner.id = 'ai-wave-banner';
    banner.style.cssText =
      'position:fixed;left:50%;top:18%;transform:translate(-50%,0);z-index:24;pointer-events:none;' +
      'font-family:ui-monospace,Consolas,monospace;font-size:18px;font-weight:800;letter-spacing:2px;' +
      'color:#f4f7fb;background:rgba(12,16,22,0.82);border:1px solid rgba(255,255,255,0.2);' +
      'border-bottom:3px solid #7fd0ff;border-radius:4px;padding:10px 22px;text-shadow:0 1px 3px #000;' +
      'opacity:0;transition:opacity .2s;';
    document.body.appendChild(banner);
    this._banner = banner;

    const over = document.createElement('div');
    over.id = 'ai-game-over';
    over.style.cssText =
      'position:fixed;inset:0;z-index:90;display:none;align-items:center;justify-content:center;' +
      'background:radial-gradient(circle at center,rgba(28,8,8,0.82) 0%,rgba(4,6,10,0.94) 100%);' +
      'font-family:ui-monospace,Consolas,monospace;color:#f4f7fb;text-align:center;';
    over.innerHTML =
      '<div style="padding:30px 44px;background:rgba(14,18,26,.92);border:1px solid rgba(255,90,90,.45);' +
      'border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,.8);">' +
      '<div style="font-size:12px;letter-spacing:4px;color:#f87171;font-weight:700;">GAME OVER</div>' +
      '<div style="font-size:38px;font-weight:800;letter-spacing:6px;margin:8px 0 22px;">YOU DIED</div>' +
      '<div style="display:flex;gap:34px;justify-content:center;margin-bottom:24px;">' +
      '<div><div style="font-size:10px;letter-spacing:2px;color:#8da2c0;">WAVE</div><div data-over="wave" style="font-size:26px;font-weight:800;"></div></div>' +
      '<div><div style="font-size:10px;letter-spacing:2px;color:#8da2c0;">SCORE</div><div data-over="score" style="font-size:26px;font-weight:800;"></div></div>' +
      '<div><div style="font-size:10px;letter-spacing:2px;color:#8da2c0;">BEST SCORE</div><div data-over="best" style="font-size:26px;font-weight:800;"></div></div>' +
      '</div>' +
      '<div style="display:flex;gap:12px;justify-content:center;">' +
      '<button type="button" data-over="again" style="padding:12px 34px;font:800 14px ui-monospace,Consolas,monospace;' +
      'letter-spacing:2px;color:#fff;background:linear-gradient(90deg,#2563eb,#1d4ed8);border:1px solid #60a5fa;' +
      'border-radius:6px;cursor:pointer;">PLAY AGAIN</button>' +
      '<button type="button" data-over="menu" style="padding:12px 34px;font:800 14px ui-monospace,Consolas,monospace;' +
      'letter-spacing:2px;color:#e8eef5;background:rgba(30,38,52,.9);border:1px solid rgba(255,255,255,.28);' +
      'border-radius:6px;cursor:pointer;">MAIN MENU</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(over);
    this._gameOverEl = over;
    over.querySelector('[data-over="again"]').addEventListener('click', () => this.restart());
    over.querySelector('[data-over="menu"]').addEventListener('click', () => this._mainMenu());

    this._updateHud();
  }

  _updateHud() {
    if (!this._hud) return;
    const total = this.soldiers.length;
    const alive = this._aliveCount();
    const text = this._intermissionT > 0
      ? `WAVE ${this.wave} CLEARED · NEXT ${this._intermissionT.toFixed(1)}s · SCORE ${this.score}`
      : `WAVE ${this.wave} · ${alive}/${total} LEFT · SCORE ${this.score}`;
    if (text !== this._lastHudText) {
      this._lastHudText = text;
      this._hud.textContent = text;
    }
  }

  _showBanner(text, duration) {
    if (!this._banner) return;
    this._banner.textContent = text;
    this._banner.style.opacity = '1';
    this._bannerT = duration;
  }

  // ----------------------------------------------------------------------
  // per-frame
  // ----------------------------------------------------------------------

  fixedUpdate(h, ctx) {
    if (ctx.config.shot) return; // frozen rig: captures stay bit-identical
    if (this._gameOver) return; // game-over screen: world stays put until Play again
    if (this._intermissionT > 0) {
      this._intermissionT -= h;
      if (this._intermissionT <= 0) {
        this._intermissionT = 0;
        this._nextWave();
      }
      return;
    }
    if (ctx.get('player').dead) {
      this._grace = SPAWN_GRACE;
      for (const s of this.soldiers) if (s.state === 'fire') s.state = 'hold';
    } else {
      this._grace -= h;
    }
    for (const s of this.soldiers) this._fixedStep(s, h, ctx);
  }

  _fixedStep(s, h, ctx) {
    if (s.dead) return;
    const p = ctx.get('player');
    s.eye.set(s.pos.x, s.pos.y + 1.5, s.pos.z);
    s.toPlayer.set(p.pos.x, p.pos.y + 1.5, p.pos.z).sub(s.eye);
    const dist = s.toPlayer.length();
    const wantYaw = Math.atan2(s.toPlayer.x, s.toPlayer.z);

    if (s.state === 'advance') {
      s.advanceT += h;
      const c = s.cover;
      s.fwd.set(c.x - s.pos.x, 0, c.z - s.pos.z);
      const d = s.fwd.length();
      if (d < 0.8 || s.advanceT > 14) {
        s.state = 'hold';
        s.advanceT = 0;
        s.noLosT = 0;
      } else {
        s.fwd.divideScalar(Math.max(d, 1e-5));
        s.vel.x = s.fwd.x * MOVE_SPEED;
        s.vel.z = s.fwd.z * MOVE_SPEED;
        s.animSpeed = MOVE_SPEED;
      }
    } else {
      s.vel.x = 0;
      s.vel.z = 0;
      s.animSpeed = 0;
      const los = this._los(s);
      if (s.state === 'hold' && los && dist < MAX_RANGE && !ctx.get('player').dead && this._grace <= 0) {
        s.state = 'fire';
        s.fireT = -Math.max(0.25, REACTION * this._diff.reaction - (this.wave - 1) * 0.06);
        s.burstLeft = BURST_MIN + Math.floor(this.rng.nextFloat() * (BURST_MAX - BURST_MIN + 1));
        s.pauseT = 0;
        s.noLosT = 0;
      } else if (s.state === 'hold' && !los && !p.dead && this._grace <= 0) {
        // Reposition toward a cover point closer to the player if stuck without LOS
        s.noLosT += h;
        if (s.noLosT > 3.5) {
          s.noLosT = 0;
          const covers = ctx.config.map === 'arena' ? ARENA_COVER : COVER_POINTS;
          let nextCover = null;
          let bestScore = (s.pos.x - p.pos.x) ** 2 + (s.pos.z - p.pos.z) ** 2;
          for (const c of covers) {
            if (c === s.cover || this._coverUsed(c)) continue;
            const dPlayer = (c.x - p.pos.x) ** 2 + (c.z - p.pos.z) ** 2;
            if (dPlayer < bestScore) {
              bestScore = dPlayer;
              nextCover = c;
            }
          }
          s.cover = nextCover || { x: p.pos.x, z: p.pos.z };
          s.state = 'advance';
          s.advanceT = 0;
        }
      } else if (s.state === 'fire') {
        s.fireT += h;
        if (s.burstLeft > 0 && s.fireT >= ROUND_INTERVAL) {
          s.fireT = 0;
          s.burstLeft--;
          this._fireRound(s, ctx, dist);
        } else if (s.burstLeft <= 0) {
          s.pauseT += h;
          if (s.pauseT >= PAUSE_MIN + this.rng.nextFloat() * (PAUSE_MAX - PAUSE_MIN)) {
            s.state = 'hold';
          }
        } else if (!los) {
          s.state = 'hold';
        }
      }
    }

    // smooth yaw toward the player while engaged
    const cur = s.outer.rotation.y;
    s.outer.rotation.y += shortestAngle(cur, wantYaw) * Math.min(1, h * (s.state === 'advance' ? 4 : 10));

    // integrate with physics (character move reuses the player's collision)
    s.delta.x = s.vel.x * h;
    s.delta.y = 0;
    s.delta.z = s.vel.z * h;
    s.center.x = s.pos.x;
    s.center.y = s.pos.y + s.half.y;
    s.center.z = s.pos.z;
    this.physics.moveCharacter(s.center, s.half, s.delta, 0.45);
    s.pos.x = s.center.x;
    s.pos.y = s.center.y - s.half.y;
    s.pos.z = s.center.z;

    s.outer.position.set(s.pos.x, s.pos.y, s.pos.z);

    // keep the hitbox glued to the body
    const b = s.box;
    b.min[0] = s.pos.x - 0.35;
    b.min[2] = s.pos.z - 0.35;
    b.max[0] = s.pos.x + 0.35;
    b.max[2] = s.pos.z + 0.35;
  }

  _los(s) {
    const p = this.ctx.get('player');
    this._camPos.set(p.pos.x, 1.5, p.pos.z);
    this._dir.set(this._camPos.x - s.eye.x, 0, this._camPos.z - s.eye.z);
    const dist = this._dir.length();
    if (dist < 1e-4) return true;
    this._dir.divideScalar(dist);
    const d = this.physics.raycastStatic(s.eye, this._dir, 1e6);
    if (!d.hit) return true;
    return d.distance > dist - 0.4;
  }

  _fireRound(s, ctx, dist) {
    const rng = this.rng;
    const aimScale = Math.max(0.55, 1 - (this.wave - 1) * 0.07);
    const spread = Math.min(0.05, (0.006 + dist * 0.0008) * aimScale);
    const a = rng.nextFloat() * Math.PI * 2;
    const r = Math.sqrt(rng.nextFloat()) * spread;
    s.muzzle.set(s.pos.x + Math.sin(s.outer.rotation.y) * 0.5, s.pos.y + 1.45, s.pos.z + Math.cos(s.outer.rotation.y) * 0.5);
    const p = ctx.get('player');
    this._end.set(p.pos.x + Math.cos(a) * r * dist, p.pos.y + 1.5, p.pos.z + Math.sin(a) * r * dist);
    ctx.events.emit('bullet:tracer', { from: s.muzzle, to: this._end, speed: 700 });
    ctx.events.emit('actor:fire', { origin: s.muzzle }); // you hear where they shoot from

    const missChance = Math.max(0.08, 0.22 - (this.wave - 1) * 0.025);
    const onTarget = this._los(s) && dist < MAX_RANGE && rng.nextFloat() > missChance;
    if (onTarget) {
      const dmg = Math.max(1, Math.round((8 + Math.floor(rng.nextFloat() * 4)) * this._diff.damage));
      ctx.events.emit('damage:dealt', {
        target: 'player',
        amount: dmg,
        headshot: rng.nextFloat() > 0.9,
        killed: false,
        point: { x: p.pos.x, y: p.pos.y + 1.4, z: p.pos.z },
      });
    }
  }

  update(dt, ctx) {
    if (ctx.config.shot) return; // frozen rig
    for (const s of this.soldiers) this._animate(s, dt);
    if (this._intermissionT > 0) this._updateHud();
    if (this._bannerT > 0) {
      this._bannerT -= dt;
      if (this._bannerT <= 0 && this._banner) this._banner.style.opacity = '0';
    }
  }

  _animate(s, dt) {
    if (s.dead) {
      s.deathT += dt;
      const k = Math.min(1, s.deathT / 0.45);
      s.outer.rotation.x = -k * Math.PI / 2;
      s.outer.position.y = s.pos.y - k * 0.85;
      if (s.deathT > 4) s.outer.visible = false;
      return;
    }
    s.phase += dt * (s.animSpeed > 0.5 ? 9 : 2.2);
    this._applyPose(s, s.phase);
  }

  _applyPose(s, phase) {
    poseSoldier(s.bones, phase, s.animSpeed > 0.5, s.state === 'fire');
  }

  dispose() {
    for (const off of this._subs) off();
    this._subs.length = 0;
    for (const s of this.soldiers) {
      this.scene.remove(s.outer);
      if (!s.dead) this.physics.removeDynamic(s.box);
    }
    this.soldiers.length = 0;
    if (this._hud) {
      this._hud.remove();
      this._hud = null;
    }
    if (this._banner) {
      this._banner.remove();
      this._banner = null;
    }
    if (this._gameOverEl) {
      this._gameOverEl.remove();
      this._gameOverEl = null;
    }
  }
}

function shortestAngle(from, to) {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

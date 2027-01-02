// player/index.js — the first-person camera and movement state machine.
//
// Owns ctx.camera. Movement (walk/run/crouch/jump, air control, auto-step)
// runs in fixedUpdate at 120 Hz through shared/movement.js — the same step
// the multiplayer server runs; look, bob, recoil decay, FOV and lean run in
// update(). Emits player:state, player:footstep and player:land so fx/audio
// can react. Everything is deterministic — no Math.random, no per-frame
// allocation beyond preallocated scratch vectors.
//
// Collision model: this.pos is the FEET position and the camera sits at
// pos + eye (see shared/movement.js).

import * as THREE from 'three';
import { createMoveState, fallDamage, settle, stepMove, EYE_STAND, KILL_Y, SPRINT } from '../../shared/movement.js';

export class PlayerSystem {
  static id = 'player';
  static deps = ['physics'];

  init(ctx) {
    this.ctx = ctx;
    this.physics = ctx.get('physics');
    this.camera = ctx.camera;
    this.rng = ctx.rng.fork(0x51a7e);

    this.pos = new THREE.Vector3(); // feet
    this.vel = new THREE.Vector3();
    // movement state (vy, yaw, grounded, surface, crouching, sprinting, eye,
    // half) lives here; the accessors below keep the public fields working.
    this.move = createMoveState(this.pos, this.vel);
    this._moveIn = { forward: 0, right: 0, jump: false, crouch: false, sprint: false, ads: 0, use: false };
    this._moveOut = { hasWish: false, landed: false, impact: 0 };
    this.pitch = 0;
    this.lean = 0;
    this.ads = 0; // 0..1, driven by weapons
    this.adsFov = 52; // the held weapon's aiming field of view
    this.lastAim = { dx: 0, dy: 0 };
    this._shake = 0;
    this._shakeTime = 0;
    this._recoilPitch = 0;
    this._recoilYaw = 0;
    this._kickPitch = 0;
    this._kickYaw = 0;
    this._kickRoll = 0;
    this._kickVPitch = 0;
    this._kickVYaw = 0;
    this._kickVRoll = 0;
    this._fovPunch = 0;
    this._fovPunchVel = 0;
    this._bobPhase = 0;
    this._stepAcc = 0;
    this._stateT = 0;
    this._dip = 0; // camera dip after a landing (m), springs back
    this._dipV = 0;
    // (re)spawned high above the map: put down on the ground at the next step
    this._settle = true;

    // scratch (reused; no per-frame allocation)
    this._e = new THREE.Euler();
    this._right = new THREE.Vector3();

    // spawn: drop onto the plaza near the fountain or arena ALPHA spawn
    const sx = ctx.config.map === 'arena' ? 0 : 6;
    const sz = ctx.config.map === 'arena' ? 29 : 16;
    this.pos.set(sx, 60, sz);
    this.vy = 0;
    this.eye = EYE_STAND;
    this.camera.position.set(this.pos.x, this.pos.y + this.eye, this.pos.z);
    // where the body was one fixed step ago, for drawing in between
    this._prevPos = new THREE.Vector3().copy(this.pos);
    this._prevEye = this.eye;

    // health + damage (enemy rounds arrive via damage:dealt with target
    // 'player'; the damage is applied HERE, by the target's own listener)
    this.health = 100;
    this.dead = false;
    // online, the server owns health, death and respawn (set by net);
    // `frozen` holds everyone still at a round start
    this.serverAuthority = false;
    this.frozen = false;
    this._deathT = 0;
    this._deathCause = null; // 'enemy' (game over) or 'fall' (respawn)
    this._respawnAt = new THREE.Vector3(sx, 60, sz);
    this._subs = [];
    const e = ctx.events;
    this._subs.push(
      e.on('damage:dealt', (p) => {
        if (!p || p.target !== 'player' || this.dead) return;
        this.health = Math.max(0, this.health - p.amount);
        e.emit('damage:taken', {
          amount: p.amount,
          from: p.point ? { x: p.point.x, y: p.point.y, z: p.point.z } : null,
          health: this.health,
        });
        if (this.health <= 0) {
          this.dead = true;
          this._deathCause = 'enemy';
          this._deathT = 0;
          // single player: the AI shows a game-over screen instead of respawning
          if (!this.serverAuthority) e.emit('player:died', { cause: 'enemy' });
        }
      }),
    );
  }

  fixedUpdate(h, ctx) {
    this._prevPos.copy(this.pos);
    this._prevEye = this.eye;
    // shot mode: the shotrig owns the camera; no physics (capture determinism)
    if (ctx.config.shot) return;
    // dead or frozen online: the server doesn't move us, so neither does prediction
    if ((this.dead || this.frozen) && this.serverAuthority) return;
    const inp = ctx.input;
    const mi = this._moveIn;
    mi.forward = (inp.isDown('forward') ? 1 : 0) - (inp.isDown('back') ? 1 : 0);
    mi.right = (inp.isDown('right') ? 1 : 0) - (inp.isDown('left') ? 1 : 0);
    mi.jump = inp.stepPressed('jump');
    mi.crouch = inp.isDown('crouch');
    mi.sprint = inp.isDown('sprint');
    mi.ads = this.ads;
    mi.use = inp.isDown('interact'); // F: plant / defuse (Bomb Defusal)
    if (this._settle) {
      this._settle = false;
      if (!this.serverAuthority) settle(this.move, this.physics); // online, the server spawns us
    }
    const res = stepMove(this.move, mi, h, this.physics, this._moveOut);
    const hasWish = res.hasWish;

    // off the map: dead (online the server decides and tells us)
    if (this.pos.y < KILL_Y && !this.dead && !this.serverAuthority) {
      const amount = this.health;
      this.health = 0;
      this.dead = true;
      this._deathCause = 'fall';
      ctx.events.emit('damage:taken', { amount, from: null, health: 0 });
      ctx.events.emit('player:kill', { killer: null, victim: 'YOU', headshot: false, byMe: false, onMe: true });
    }

    if (res.landed) {
      ctx.events.emit('player:land', { velocity: res.impact, surface: this.surface });
      this.addShake(Math.min(0.6, res.impact * 0.05));
      // the knees give: the camera sinks and springs back
      this._dipV = Math.max(this._dipV, Math.min(3, res.impact * 0.12));
      // a hard landing hurts (online the server decides and tells us)
      const damage = fallDamage(res.impact);
      if (damage > 0 && !this.dead && !this.serverAuthority) {
        this.health = Math.max(0, this.health - damage);
        ctx.events.emit('damage:taken', { amount: damage, from: null, health: this.health });
        if (this.health <= 0) {
          this.dead = true;
          this._deathCause = 'fall';
          ctx.events.emit('player:kill', { killer: null, victim: 'YOU', headshot: false, byMe: false, onMe: true, fall: true });
        }
      }
    }

    // footsteps (distance-based)
    if (this.grounded && hasWish) {
      const hSpeed = Math.hypot(this.vel.x, this.vel.z);
      this._stepAcc += hSpeed * h;
      const stepDist = this.sprinting ? 3.4 : 2.2;
      if (this._stepAcc >= stepDist) {
        this._stepAcc = 0;
        ctx.events.emit('player:footstep', {
          position: { x: this.pos.x, y: this.pos.y, z: this.pos.z },
          surface: this.surface,
          running: this.sprinting,
        });
      }
    } else {
      this._stepAcc = 0;
    }

    // camera follows the body (bob applied in update)
    this.camera.position.set(this.pos.x, this.pos.y + this.eye, this.pos.z);

    // state event at 10 Hz
    this._stateT += h;
    if (this._stateT >= 0.1) {
      this._stateT = 0;
      ctx.events.emit('player:state', {
        stance: this.crouching ? 'crouch' : 'stand',
        sprinting: this.sprinting,
        sliding: false,
        ads: this.ads > 0.5,
      });
    }
  }

  update(dt, ctx) {
    // shot mode: camera pose is owned by the shotrig (capture determinism)
    if (ctx.config.shot) return;

    // death / respawn (online, the server respawns us)
    if (this.dead) {
      // killed by an enemy in single player: wait for the game-over screen's
      // Play again button
      if (!this.serverAuthority && this._deathCause === 'enemy') return;
      this._deathT += dt;
      if (this._deathT > 3 && !this.serverAuthority) this.respawn();
      return;
    }
    const inp = ctx.input;
    // look
    const aim = inp.consumeAim();
    // a scope (zoom past 40°) slows the mouse in step with the zoom; regular ADS slows by 35%
    const adsScale = this.adsFov < 40 ? 1 - this.ads * (1 - this.adsFov / ctx.config.fov) : 1 - this.ads * 0.35;
    const sens = ctx.config.mouseSensitivity * adsScale;
    this.lastAim.dx = aim.dx;
    this.lastAim.dy = aim.dy;
    this.yaw -= aim.dx * sens;
    this.pitch -= aim.dy * sens * (ctx.config.invertY ? -1 : 1);
    this.pitch = THREE.MathUtils.clamp(this.pitch, -1.5, 1.5);

    // lean (Q/E)
    const leanIn = (inp.isDown('leanRight') ? 1 : 0) - (inp.isDown('leanLeft') ? 1 : 0);
    const leanTarget = leanIn * (this.ads < 0.4 ? 1 : 0.2);
    this.lean += (leanTarget - this.lean) * Math.min(1, dt * 10);

    // recoil / kick / shake / fov-punch decay
    const decay = Math.exp(-dt * 8);
    this._recoilPitch *= decay;
    this._recoilYaw *= decay;

    this._shake = Math.max(0, this._shake - dt * 2.4);
    this._shakeTime += dt;

    // second-order springs: camera kick (snappy impulse, smooth return) and
    // dynamic FOV punch. Stepped at 1/60 s at most: in one long step (a slow
    // frame) they gain energy each time and throw the view around.
    const kKick = 190;
    const cKick = 20;
    const kFov = 140;
    const cFov = 16;
    for (let left = dt; left > 1e-6; left -= 1 / 60) {
      const h = Math.min(left, 1 / 60);
      this._kickVPitch += (-kKick * this._kickPitch - cKick * this._kickVPitch) * h;
      this._kickPitch += this._kickVPitch * h;
      this._kickVYaw += (-kKick * this._kickYaw - cKick * this._kickVYaw) * h;
      this._kickYaw += this._kickVYaw * h;
      this._kickVRoll += (-kKick * this._kickRoll - cKick * this._kickVRoll) * h;
      this._kickRoll += this._kickVRoll * h;
      this._fovPunchVel += (-kFov * this._fovPunch - cFov * this._fovPunchVel) * h;
      this._fovPunch += this._fovPunchVel * h;
    }
    // landing dip: a stiff, damped spring pulled back to 0
    this._dipV -= (this._dip * 140 + this._dipV * 18) * Math.min(dt, 0.05);
    this._dip = Math.max(0, this._dip + this._dipV * Math.min(dt, 0.05));
    if (this._dip === 0 && this._dipV < 0) this._dipV = 0;

    // head bob
    const hSpeed = Math.hypot(this.vel.x, this.vel.z);
    const bobAmp = this.grounded ? Math.min(1, hSpeed / SPRINT) : 0;
    this._bobPhase += dt * (6 + hSpeed * 1.2) * (1 - this.ads * 0.8);
    const bobX = Math.cos(this._bobPhase * 2) * 0.012 * bobAmp;
    const bobY = Math.abs(Math.sin(this._bobPhase)) * 0.014 * bobAmp;
    const bobRoll = Math.sin(this._bobPhase) * 0.004 * bobAmp;

    // camera shake (seeded + multi-freq; only draw when active so rng stays quiet)
    const shA = this._shake;
    const shP = shA > 0.001
      ? ((this.rng.nextFloat() * 2 - 1) * 0.012 + Math.sin(this._shakeTime * 55) * 0.006) * shA
      : 0;
    const shY = shA > 0.001
      ? ((this.rng.nextFloat() * 2 - 1) * 0.012 + Math.cos(this._shakeTime * 47) * 0.006) * shA
      : 0;
    const shR = shA > 0.001 ? Math.sin(this._shakeTime * 63) * 0.008 * shA : 0;

    // compose camera orientation (YXZ, matching flycam conventions)
    this._e.set(
      this.pitch + this._recoilPitch + this._kickPitch + shP + bobY * 0.6,
      this.yaw + this._recoilYaw + this._kickYaw + shY,
      this.lean * 0.05 + this._kickRoll + shR + bobRoll,
      'YXZ',
    );
    this.camera.quaternion.setFromEuler(this._e);

    // lean lateral offset + bob
    this._right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    // The body moves in 120 Hz steps and the screen does not (1, 2 or no steps
    // land in a frame), so draw between the last two steps or movement judders.
    const snap = this._prevPos.distanceToSquared(this.pos) > 1; // respawn, teleport
    const a = snap ? 1 : ctx.time?.state.alpha ?? 1; // tests pass no clock
    const prev = this._prevPos;
    this.camera.position.set(
      prev.x + (this.pos.x - prev.x) * a + this._right.x * this.lean * 0.11 + bobX,
      prev.y + (this.pos.y - prev.y) * a + this._prevEye + (this.eye - this._prevEye) * a + bobY - this._dip,
      prev.z + (this.pos.z - prev.z) * a + this._right.z * this.lean * 0.11,
    );

    // FOV: base + sprint kick + dynamic punch, minus ADS zoom (weapons drive ads)
    const base = ctx.config.fov;
    const target = base + (this.sprinting ? 4 : 0) + this._fovPunch * 3 - this.ads * (base - this.adsFov);
    const fov = this.camera.fov + (target - this.camera.fov) * Math.min(1, dt * 10);
    if (Math.abs(fov - this.camera.fov) > 0.01) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  // ---- public API for weapons / fx ----

  // Back to the spawn point at full health (fall respawn, or Play again).
  respawn() {
    this.dead = false;
    this.health = 100;
    this._deathT = 0;
    this._deathCause = null;
    this.pos.copy(this._respawnAt);
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this._settle = true;
    this.pitch = 0;
  }

  applyRecoil(pitch, yaw, roll = 0) {
    this._recoilPitch += pitch;
    this._recoilYaw += yaw;
    this._kickVPitch += pitch * 14;
    this._kickVYaw += yaw * 12;
    this._kickVRoll += roll * 16;
  }

  addShake(amount) {
    this._shake = Math.min(1.8, this._shake + amount);
  }

  addFovPunch(amount) {
    this._fovPunchVel += amount * 14;
  }

  // `fov`: the held weapon's aiming field of view (shared/weapons.js)
  setAds(v, fov = 52) {
    this.ads = v;
    this.adsFov = fov;
  }

  getEyeWorld(out) {
    out.set(this.pos.x, this.pos.y + this.eye, this.pos.z);
    return out;
  }

  // The input the last fixed step moved with (reused object; copy it). The
  // net system sends it to the server and replays it when reconciling.
  get lastMoveInput() { return this._moveIn; }

  // ---- movement state accessors (state lives in this.move) ----

  get vy() { return this.move.vy; }
  set vy(v) { this.move.vy = v; }
  get yaw() { return this.move.yaw; }
  set yaw(v) { this.move.yaw = v; }
  get grounded() { return this.move.grounded; }
  get surface() { return this.move.surface; }
  get crouching() { return this.move.crouching; }
  get sprinting() { return this.move.sprinting; }
  get eye() { return this.move.eye; }
  set eye(v) { this.move.eye = v; }
  get half() { return this.move.half; }

  dispose() {
    for (const off of this._subs) off();
    this._subs.length = 0;
  }
}

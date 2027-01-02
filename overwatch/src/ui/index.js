// ui/index.js — the DOM HUD.
//
// Owns: crosshair (with fire/ADS dynamics), hitmarkers, health bar, damage
// vignette and the killfeed. The ammo readout lives with the weapons viewmodel
// (it is part of that subsystem's HUD element). Everything is plain DOM styled
// to sit on top of the canvas; nothing here is read by the pixel gate, and in
// shot mode no events fire so the HUD stays at rest.

import { MenuManager } from './menu.js';
import { TouchControls } from './touch.js';

export class UiSystem {
  static id = 'ui';
  static deps = ['player', 'weapons', 'render'];

  init(ctx) {
    this.ctx = ctx;
    this.player = ctx.get('player');
    this.weapons = ctx.get('weapons');
    this._subs = [];
    this._hitT = 0;
    this._killT = 0;
    this._headshotHit = false;
    this._hurtT = 0;
    this._crossKick = 0;
    this._streak = 0;
    this._elimT = 0;
    this._pulseT = 0;

    if (ctx.config.shot) return; // no DOM HUD in captured frames

    this._build();
    this._wire();
    this.menu = new MenuManager(ctx);
    this.menu.init();
    this.touch = new TouchControls(ctx);
    this.touch.init();
  }

  _build() {
    const el = document.createElement('div');
    el.id = 'hud';
    el.style.cssText =
      'position:fixed;inset:0;z-index:25;pointer-events:none;font-family:ui-monospace,Consolas,monospace;';

    // crosshair: center dot + 4 ticks, gap scales with fire kick / ADS
    const ch = document.createElement('div');
    ch.id = 'hud-cross';
    ch.style.cssText =
      'position:absolute;left:50%;top:50%;width:0;height:0;transform:translate(-50%,-50%);';
    const mk = (x, y, w, h, extra = '') => {
      const d = document.createElement('div');
      d.style.cssText = `position:absolute;${x};${y};width:${w};height:${h};` +
        'background:#e8eef5;box-shadow:0 0 0 1px rgba(0,0,0,.75);' + extra;
      ch.appendChild(d);
      return d;
    };
    this._chTop = mk('left:-1px', 'top:-8px', '2px', '7px');
    this._chBot = mk('left:-1px', 'top:1px', '2px', '7px');
    this._chL = mk('left:-8px', 'top:-1px', '7px', '2px');
    this._chR = mk('left:1px', 'top:-1px', '7px', '2px');
    mk('left:-1px', 'top:-1px', '2px', '2px', 'border-radius:50%;');
    el.appendChild(ch);
    this._cross = ch;
    this._ticks = [this._chTop, this._chBot, this._chL, this._chR];

    // hitmarker: rotating X, flashes on a confirmed hit
    const hm = document.createElement('div');
    hm.id = 'hud-hit';
    hm.style.cssText =
      'position:absolute;left:50%;top:50%;width:26px;height:26px;transform:translate(-50%,-50%) rotate(45deg);' +
      'opacity:0;border-left:3px solid #fff;border-right:3px solid #fff;';
    el.appendChild(hm);
    this._hit = hm;

    // health bar + number
    const hb = document.createElement('div');
    hb.id = 'hud-health';
    hb.style.cssText = 'position:absolute;left:28px;bottom:22px;width:240px;';
    const fill = document.createElement('div');
    fill.style.cssText = 'height:12px;background:rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.25);border-radius:3px;overflow:hidden;';
    this._hpFill = document.createElement('div');
    this._hpFill.style.cssText = 'height:100%;width:100%;background:linear-gradient(90deg,#3fae5a,#7fe08a);transition:width .2s;';
    fill.appendChild(this._hpFill);
    this._hpNum = document.createElement('div');
    this._hpNum.style.cssText = 'margin-top:4px;font-size:13px;color:#dfe6ee;text-shadow:0 1px 2px #000;';
    hb.appendChild(fill);
    hb.appendChild(this._hpNum);
    el.appendChild(hb);

    // damage vignette
    const vg = document.createElement('div');
    vg.id = 'hud-vignette';
    vg.style.cssText =
      'position:absolute;inset:0;opacity:0;transition:opacity .25s;' +
      'background:radial-gradient(ellipse at center,transparent 42%,rgba(160,10,10,.55) 100%);';
    el.appendChild(vg);
    this._vignette = vg;

    // killfeed
    const kf = document.createElement('div');
    kf.id = 'hud-killfeed';
    kf.style.cssText = 'position:absolute;right:24px;top:20px;display:flex;flex-direction:column;gap:4px;align-items:flex-end;';
    el.appendChild(kf);
    this._killfeed = kf;

    // Roblox-tactical elimination / XP streak banner (center-bottom)
    const elim = document.createElement('div');
    elim.id = 'hud-elim';
    elim.style.cssText =
      'position:absolute;left:50%;bottom:18%;transform:translate(-50%,0) scale(0.92);' +
      'padding:6px 16px;border-radius:4px;background:rgba(12,16,22,0.78);' +
      'border:1px solid rgba(255,255,255,0.16);border-bottom:3px solid #ff4d4d;' +
      'color:#f4f7fb;font-weight:700;font-size:14px;letter-spacing:1.4px;' +
      'text-shadow:0 1px 3px #000;opacity:0;transition:opacity 0.14s,transform 0.14s;text-align:center;';
    el.appendChild(elim);
    this._elim = elim;

    document.body.appendChild(el);
    this._el = el;
  }

  _wire() {
    const e = this.ctx.events;
    // player's bullet confirmed on a soldier -> hitmarker
    this._subs.push(
      e.on('damage:dealt', (p) => {
        if (!p || p.target === 'player') return; // enemy rounds don't mark
        this._hitT = 0.16;
        this._headshotHit = Boolean(p.headshot);
        if (p.killed) {
          this._killT = 0.32;
          if (!this.player.serverAuthority) {
            this._showElim(nameOf(p.actor), Boolean(p.headshot));
          }
        }
      }),
      e.on('actor:death', (p) => {
        this._feed('YOU ▸ ' + nameOf(p.actor), true);
      }),
      e.on('damage:taken', (p) => {
        this._hurtT = 0.5;
        this._feed(`DAMAGE ${Math.round(p.amount)}`, false);
        if (p.health <= 0) {
          this._streak = 0;
          this._feed('YOU DIED', true);
        }
      }),
      e.on('weapon:fire', () => {
        this._crossKick = 1;
      }),
      // multiplayer kills (net): every kill in the room, ours highlighted
      e.on('player:kill', (p) => {
        if (p.onMe) this._streak = 0;
        if (p.killer === null) {
          const how = p.bomb
            ? p.onMe ? 'WERE KILLED BY THE BOMB' : 'WAS KILLED BY THE BOMB'
            : p.fall ? 'FELL TO ' + (p.onMe ? 'YOUR' : 'THEIR') + ' DEATH' : 'FELL OFF THE MAP';
          this._feed(`${p.onMe ? 'YOU' : p.victim} ${how}`, p.onMe);
          return;
        }
        if (p.byMe) this._showElim(p.victim, Boolean(p.headshot));
        const hs = p.headshot ? ' ✛' : '';
        const gun = p.weapon ? ` [${p.weapon}]` : '';
        this._feed(`${p.byMe ? 'YOU' : p.killer}${gun} ▸ ${p.onMe ? 'YOU' : p.victim}${hs}`, p.byMe || p.onMe);
      }),
    );
  }

  _showElim(victim, headshot) {
    if (!this._elim) return;
    this._streak += 1;
    this._elimT = 2.1;
    const pts = headshot ? 150 : 100;
    const streakLabel =
      this._streak >= 4 ? ` • ${this._streak}x UNSTOPPABLE`
        : this._streak === 3 ? ' • TRIPLE KILL'
        : this._streak === 2 ? ' • DOUBLE KILL'
        : '';
    const hsTag = headshot ? 'HEADSHOT ' : 'ELIMINATED ';
    this._elim.textContent = `+${pts} ${hsTag}${victim || 'HOSTILE'}${streakLabel}`;
    this._elim.style.borderBottomColor = headshot ? '#ffcc33' : '#ff4d4d';
    this._elim.style.opacity = '1';
    this._elim.style.transform = 'translate(-50%,0) scale(1)';
  }

  _feed(text, kill) {
    if (!this._killfeed) return;
    const row = document.createElement('div');
    row.textContent = text;
    row.style.cssText =
      'background:rgba(0,0,0,.55);padding:3px 9px;border-radius:3px;font-size:12px;letter-spacing:.5px;' +
      `color:${kill ? '#ffd2d2' : '#dfe6ee'};border-left:2px solid ${kill ? '#c33' : '#7fd0ff'};` +
      'text-shadow:0 1px 1px #000;animation:fadeIn .15s;';
    this._killfeed.appendChild(row);
    while (this._killfeed.children.length > 5) this._killfeed.removeChild(this._killfeed.firstChild);
    setTimeout(() => row.remove(), 3200);
  }

  update(dt) {
    if (!this._el) return;
    const p = this.player;
    const w = this.weapons;

    // health (+ low-HP pulse)
    const hp = p && p.health !== undefined ? p.health : 100;
    const max = 100;
    this._hpFill.style.width = `${Math.max(0, Math.min(100, hp / max * 100))}%`;
    this._hpFill.style.background = hp > 50 ? 'linear-gradient(90deg,#3fae5a,#7fe08a)' : hp > 25 ? 'linear-gradient(90deg,#d9a03c,#f0c060)' : 'linear-gradient(90deg,#c23,#f05050)';
    this._pulseT += dt;
    this._hpFill.style.opacity = hp > 0 && hp <= 25 ? String(0.65 + 0.35 * Math.sin(this._pulseT * 10)) : '1';
    this._hpNum.textContent = `${Math.ceil(hp)} / ${max}`;

    // hitmarker + headshot/kill flash
    this._hitT -= dt;
    this._killT -= dt;
    const hmOpacity = this._killT > 0 ? 0.98 : this._hitT > 0 ? 0.75 : 0;
    this._hit.style.opacity = String(hmOpacity);
    this._hit.style.borderColor = this._headshotHit ? '#ffcc33' : this._killT > 0 ? '#ff5a4a' : '#ffffff';
    this._hit.style.transform = `translate(-50%,-50%) rotate(45deg) scale(${1 + (this._hitT > 0 || this._killT > 0 ? (1 - Math.max(this._hitT, this._killT) / 0.32) * 0.45 : 0)})`;

    // elimination banner decay
    if (this._elim && this._elimT > 0) {
      this._elimT -= dt;
      if (this._elimT <= 0) {
        this._elim.style.opacity = '0';
        this._elim.style.transform = 'translate(-50%,0) scale(0.92)';
      }
    }

    // damage vignette
    this._hurtT -= dt;
    this._vignette.style.opacity = String(Math.max(0, Math.min(1, this._hurtT * 2)));

    // crosshair: 5px from the centre at rest, opens while firing, pulls in on
    // ADS. It stays up while aiming and scoped.
    this._crossKick = Math.max(0, this._crossKick - dt * 6);
    const ads = w ? w.ads : 0;
    const gap = 5 + this._crossKick * 8 - ads * 3;
    const out = `${-(gap + 7).toFixed(1)}px`; // 7px = tick length
    const inn = `${gap.toFixed(1)}px`;
    this._chTop.style.top = out;
    this._chBot.style.top = inn;
    this._chL.style.left = out;
    this._chR.style.left = inn;
    this._cross.style.opacity = p && p.dead ? '0' : '1';
    if (this.touch) this.touch.update(dt);
  }

  dispose() {
    for (const off of this._subs) off();
    this._subs.length = 0;
    if (this._el) this._el.remove();
    if (this.menu) this.menu.dispose();
    if (this.touch) this.touch.dispose();
  }
}

const NAMES = ['VEGA', 'CRANE', 'SABLE', 'ORTIZ', 'KELLER', 'NASH', 'HOLT', 'REYES'];
function nameOf(actor) {
  if (!actor) return 'HOSTILE';
  const i = actor.box ? (actor.box.min[0] * 7 + actor.box.min[2] * 13) % NAMES.length : 0;
  return NAMES[Math.abs(i) | 0];
}

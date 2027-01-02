// ui/touch.js — unobtrusive virtual touch controls for mobile/tablet devices.
//
// Only activates on touch-capable devices and never in shot mode.
// Feeds movement/jump/reload/weapon-switch via synthetic KeyboardEvents on
// document (handled by core/input.js) and look/fire/ADS via clean wrappers
// on ctx.input (restored in dispose()).

const MAX_STICK_RADIUS = 44;
const STICK_DEADZONE = 0.22;
const SPRINT_THRESHOLD = 0.85;
const LOOK_SCALE = 2.4;

export function isTouchDevice() {
  if (typeof window === 'undefined') return false;
  return (
    'ontouchstart' in window ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) ||
    Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
  );
}

export class TouchControls {
  constructor(ctx) {
    this.ctx = ctx;
    this._root = null;
    this._style = null;
    this._stickBase = null;
    this._stickKnob = null;
    this._lookZone = null;
    this._adsBtn = null;
    this._swapBtn = null;
    this._unsubs = [];
    this._activeKeys = new Set();
    this._origInput = null;
    this._stickId = null;
    this._lookId = null;
    this._lookLastX = 0;
    this._lookLastY = 0;
    this._fireId = null;
    this._jumpId = null;
    this._reloadId = null;
    this._swapId = null;
    this._swapCode = null;
    this._touchAim = { dx: 0, dy: 0 };
    this._touchButtons = {
      fire: false,
      ads: false,
      firePressed: false,
      adsPressed: false,
    };
  }

  init() {
    if (this.ctx.config?.shot) return;
    if (!isTouchDevice() || typeof document === 'undefined') return;

    this._hookInput();
    this._injectStyles();
    this._buildDom();
    this._wireEvents();
  }

  _hookInput() {
    const inp = this.ctx.input;
    if (!inp || this._origInput) return;

    const fireDesc = Object.getOwnPropertyDescriptor(inp, 'fire');
    const adsDesc = Object.getOwnPropertyDescriptor(inp, 'ads');
    const origFirePressed = inp.firePressed.bind(inp);
    const origAdsPressed = inp.adsPressed.bind(inp);
    const origClearAds = inp.clearAds.bind(inp);
    const origConsumeAim = inp.consumeAim.bind(inp);
    const origEndFrame = inp.endFrame.bind(inp);

    this._origInput = {
      fireDesc,
      adsDesc,
      firePressed: inp.firePressed,
      adsPressed: inp.adsPressed,
      clearAds: inp.clearAds,
      consumeAim: inp.consumeAim,
      endFrame: inp.endFrame,
    };

    Object.defineProperty(inp, 'fire', {
      configurable: true,
      enumerable: true,
      get: () => Boolean(fireDesc?.get?.call(inp)) || this._touchButtons.fire,
    });

    Object.defineProperty(inp, 'ads', {
      configurable: true,
      enumerable: true,
      get: () => Boolean(adsDesc?.get?.call(inp)) || this._touchButtons.ads,
    });

    inp.firePressed = () => origFirePressed() || this._touchButtons.firePressed;
    inp.adsPressed = () => origAdsPressed() || this._touchButtons.adsPressed;
    inp.clearAds = () => {
      origClearAds(); // the on-screen ADS toggle lets go with the mouse one
      this._touchButtons.ads = false;
      this._adsBtn?.classList.remove('active');
    };

    inp.consumeAim = () => {
      const out = origConsumeAim();
      out.dx += this._touchAim.dx;
      out.dy += this._touchAim.dy;
      return out;
    };

    inp.endFrame = () => {
      origEndFrame();
      this._touchAim.dx = 0;
      this._touchAim.dy = 0;
      this._touchButtons.firePressed = false;
      this._touchButtons.adsPressed = false;
    };
  }

  _unhookInput() {
    const inp = this.ctx.input;
    const orig = this._origInput;
    if (!inp || !orig) return;

    if (orig.fireDesc) Object.defineProperty(inp, 'fire', orig.fireDesc);
    if (orig.adsDesc) Object.defineProperty(inp, 'ads', orig.adsDesc);
    inp.firePressed = orig.firePressed;
    inp.adsPressed = orig.adsPressed;
    inp.clearAds = orig.clearAds;
    inp.consumeAim = orig.consumeAim;
    inp.endFrame = orig.endFrame;
    this._origInput = null;
  }

  _injectStyles() {
    if (document.getElementById('ow-touch-styles')) return;
    const style = document.createElement('style');
    style.id = 'ow-touch-styles';
    style.textContent = `
      #ow-touch-controls {
        position: fixed;
        inset: 0;
        z-index: 28;
        pointer-events: none;
        user-select: none;
        -webkit-user-select: none;
        touch-action: none;
        font-family: ui-monospace, Consolas, monospace;
      }
      .ow-touch-look {
        position: absolute;
        left: 45%;
        top: 0;
        right: 0;
        bottom: 0;
        z-index: 1;
        pointer-events: auto;
        touch-action: none;
      }
      .ow-touch-stick {
        position: absolute;
        left: 24px;
        bottom: 72px;
        width: 124px;
        height: 124px;
        border-radius: 50%;
        background: rgba(12, 18, 28, 0.28);
        border: 2px solid rgba(255, 255, 255, 0.2);
        box-shadow: inset 0 0 12px rgba(0, 0, 0, 0.35);
        z-index: 2;
        pointer-events: auto;
        touch-action: none;
      }
      .ow-touch-knob {
        position: absolute;
        left: 50%;
        top: 50%;
        width: 48px;
        height: 48px;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        background: rgba(232, 238, 245, 0.42);
        border: 1.5px solid rgba(255, 255, 255, 0.55);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
        pointer-events: none;
      }
      .ow-touch-btn {
        position: absolute;
        z-index: 2;
        pointer-events: auto;
        touch-action: none;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
        background: rgba(12, 18, 28, 0.36);
        border: 1.5px solid rgba(255, 255, 255, 0.26);
        color: rgba(240, 245, 252, 0.9);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.8px;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
        transition: background 0.08s ease, border-color 0.08s ease, transform 0.08s ease;
      }
      .ow-touch-btn.active {
        background: rgba(255, 196, 80, 0.38);
        border-color: rgba(255, 210, 122, 0.85);
        transform: scale(0.94);
      }
      .ow-touch-fire {
        right: 28px;
        bottom: 132px;
        width: 68px;
        height: 68px;
        background: rgba(210, 56, 48, 0.42);
        border-color: rgba(255, 130, 120, 0.55);
        font-size: 12px;
      }
      .ow-touch-fire.active {
        background: rgba(235, 68, 56, 0.68);
        border-color: rgba(255, 180, 170, 0.9);
      }
      .ow-touch-ads {
        right: 108px;
        bottom: 142px;
        width: 54px;
        height: 54px;
      }
      .ow-touch-jump {
        right: 108px;
        bottom: 78px;
        width: 52px;
        height: 52px;
      }
      .ow-touch-reload {
        right: 170px;
        bottom: 118px;
        width: 46px;
        height: 46px;
      }
      .ow-touch-swap {
        right: 170px;
        bottom: 60px;
        width: 46px;
        height: 46px;
      }
      .ow-touch-pause {
        left: 16px;
        top: 16px;
        width: 38px;
        height: 38px;
        border-radius: 8px;
        font-size: 15px;
      }
    `;
    document.head.appendChild(style);
    this._style = style;
  }

  _buildDom() {
    const root = document.createElement('div');
    root.id = 'ow-touch-controls';

    const lookZone = document.createElement('div');
    lookZone.className = 'ow-touch-look';

    const stickBase = document.createElement('div');
    stickBase.className = 'ow-touch-stick';
    const stickKnob = document.createElement('div');
    stickKnob.className = 'ow-touch-knob';
    stickBase.appendChild(stickKnob);

    const mkBtn = (cls, label) => {
      const b = document.createElement('div');
      b.className = `ow-touch-btn ${cls}`;
      b.textContent = label;
      return b;
    };

    this._fireBtn = mkBtn('ow-touch-fire', 'FIRE');
    this._adsBtn = mkBtn('ow-touch-ads', 'ADS');
    this._jumpBtn = mkBtn('ow-touch-jump', 'JUMP');
    this._reloadBtn = mkBtn('ow-touch-reload', 'RLD');
    this._swapBtn = mkBtn('ow-touch-swap', 'SWAP');
    this._pauseBtn = mkBtn('ow-touch-pause', '☰');

    root.append(
      lookZone,
      stickBase,
      this._fireBtn,
      this._adsBtn,
      this._jumpBtn,
      this._reloadBtn,
      this._swapBtn,
      this._pauseBtn,
    );
    document.body.appendChild(root);

    this._root = root;
    this._lookZone = lookZone;
    this._stickBase = stickBase;
    this._stickKnob = stickKnob;
  }

  _on(el, type, fn, opts) {
    el.addEventListener(type, fn, opts);
    this._unsubs.push(() => el.removeEventListener(type, fn, opts));
  }

  _dispatchKey(type, code) {
    const ev =
      typeof KeyboardEvent !== 'undefined'
        ? new KeyboardEvent(type, { code, bubbles: true, cancelable: true })
        : Object.assign(new Event(type, { bubbles: true, cancelable: true }), { code });
    document.dispatchEvent(ev);
  }

  _setKey(code, down) {
    if (down) {
      if (!this._activeKeys.has(code)) {
        this._activeKeys.add(code);
        this._dispatchKey('keydown', code);
      }
    } else if (this._activeKeys.has(code)) {
      this._activeKeys.delete(code);
      this._dispatchKey('keyup', code);
    }
  }

  _updateStick(touch) {
    const rect = this._stickBase.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    let dx = touch.clientX - cx;
    let dy = touch.clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > MAX_STICK_RADIUS && dist > 0) {
      const s = MAX_STICK_RADIUS / dist;
      dx *= s;
      dy *= s;
    }
    this._stickKnob.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${dy.toFixed(1)}px))`;

    const nx = dx / MAX_STICK_RADIUS;
    const ny = dy / MAX_STICK_RADIUS;
    this._setKey('KeyW', ny < -STICK_DEADZONE);
    this._setKey('KeyS', ny > STICK_DEADZONE);
    this._setKey('KeyA', nx < -STICK_DEADZONE);
    this._setKey('KeyD', nx > STICK_DEADZONE);
    this._setKey('ShiftLeft', Math.hypot(nx, ny) > SPRINT_THRESHOLD && ny < -0.4);
  }

  _resetStick() {
    this._stickId = null;
    if (this._stickKnob) {
      this._stickKnob.style.transform = 'translate(-50%, -50%)';
    }
    this._setKey('KeyW', false);
    this._setKey('KeyS', false);
    this._setKey('KeyA', false);
    this._setKey('KeyD', false);
    this._setKey('ShiftLeft', false);
  }

  _findTouch(list, id) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].identifier === id) return list[i];
    }
    return null;
  }

  _wireEvents() {
    const opts = { passive: false };

    // Left thumbstick (WASD + sprint)
    this._on(this._stickBase, 'touchstart', (e) => {
      e.preventDefault();
      if (this._stickId !== null || e.changedTouches.length === 0) return;
      const t = e.changedTouches[0];
      this._stickId = t.identifier;
      this._updateStick(t);
    }, opts);

    this._on(this._stickBase, 'touchmove', (e) => {
      if (this._stickId === null) return;
      const t = this._findTouch(e.changedTouches, this._stickId);
      if (!t) return;
      e.preventDefault();
      this._updateStick(t);
    }, opts);

    const endStick = (e) => {
      if (this._stickId === null) return;
      if (this._findTouch(e.changedTouches, this._stickId)) {
        e.preventDefault();
        this._resetStick();
      }
    };
    this._on(this._stickBase, 'touchend', endStick, opts);
    this._on(this._stickBase, 'touchcancel', endStick, opts);

    // Right-half camera look drag
    this._on(this._lookZone, 'touchstart', (e) => {
      e.preventDefault();
      if (this._lookId !== null || e.changedTouches.length === 0) return;
      const t = e.changedTouches[0];
      this._lookId = t.identifier;
      this._lookLastX = t.clientX;
      this._lookLastY = t.clientY;
    }, opts);

    this._on(this._lookZone, 'touchmove', (e) => {
      if (this._lookId === null) return;
      const t = this._findTouch(e.changedTouches, this._lookId);
      if (!t) return;
      e.preventDefault();
      const dx = t.clientX - this._lookLastX;
      const dy = t.clientY - this._lookLastY;
      this._lookLastX = t.clientX;
      this._lookLastY = t.clientY;
      this._touchAim.dx += dx * LOOK_SCALE;
      this._touchAim.dy += dy * LOOK_SCALE;
    }, opts);

    const endLook = (e) => {
      if (this._lookId === null) return;
      if (this._findTouch(e.changedTouches, this._lookId)) {
        e.preventDefault();
        this._lookId = null;
      }
    };
    this._on(this._lookZone, 'touchend', endLook, opts);
    this._on(this._lookZone, 'touchcancel', endLook, opts);

    // Fire (hold)
    this._on(this._fireBtn, 'touchstart', (e) => {
      e.preventDefault();
      if (this._fireId !== null || e.changedTouches.length === 0) return;
      this._fireId = e.changedTouches[0].identifier;
      this._touchButtons.fire = true;
      this._touchButtons.firePressed = true;
      this._fireBtn.classList.add('active');
    }, opts);

    const endFire = (e) => {
      if (this._fireId === null) return;
      if (this._findTouch(e.changedTouches, this._fireId)) {
        e.preventDefault();
        this._fireId = null;
        this._touchButtons.fire = false;
        this._fireBtn.classList.remove('active');
      }
    };
    this._on(this._fireBtn, 'touchend', endFire, opts);
    this._on(this._fireBtn, 'touchcancel', endFire, opts);

    // ADS (tap toggle)
    this._on(this._adsBtn, 'touchstart', (e) => {
      e.preventDefault();
      this._touchButtons.ads = !this._touchButtons.ads;
      if (this._touchButtons.ads) this._touchButtons.adsPressed = true;
      this._adsBtn.classList.toggle('active', this._touchButtons.ads);
    }, opts);

    // Jump (Space)
    this._on(this._jumpBtn, 'touchstart', (e) => {
      e.preventDefault();
      if (this._jumpId !== null || e.changedTouches.length === 0) return;
      this._jumpId = e.changedTouches[0].identifier;
      this._setKey('Space', true);
      this._jumpBtn.classList.add('active');
    }, opts);

    const endJump = (e) => {
      if (this._jumpId === null) return;
      if (this._findTouch(e.changedTouches, this._jumpId)) {
        e.preventDefault();
        this._jumpId = null;
        this._setKey('Space', false);
        this._jumpBtn.classList.remove('active');
      }
    };
    this._on(this._jumpBtn, 'touchend', endJump, opts);
    this._on(this._jumpBtn, 'touchcancel', endJump, opts);

    // Reload (KeyR)
    this._on(this._reloadBtn, 'touchstart', (e) => {
      e.preventDefault();
      if (this._reloadId !== null || e.changedTouches.length === 0) return;
      this._reloadId = e.changedTouches[0].identifier;
      this._setKey('KeyR', true);
      this._reloadBtn.classList.add('active');
    }, opts);

    const endReload = (e) => {
      if (this._reloadId === null) return;
      if (this._findTouch(e.changedTouches, this._reloadId)) {
        e.preventDefault();
        this._reloadId = null;
        this._setKey('KeyR', false);
        this._reloadBtn.classList.remove('active');
      }
    };
    this._on(this._reloadBtn, 'touchend', endReload, opts);
    this._on(this._reloadBtn, 'touchcancel', endReload, opts);

    // Switch Weapon (Digit1 <-> Digit2)
    this._on(this._swapBtn, 'touchstart', (e) => {
      e.preventDefault();
      if (this._swapId !== null || e.changedTouches.length === 0) return;
      this._swapId = e.changedTouches[0].identifier;
      const w = this.ctx.peek?.('weapons');
      const nextCode = w && w.slot === 0 ? 'Digit2' : 'Digit1';
      this._swapCode = nextCode;
      this._setKey(nextCode, true);
      this._swapBtn.classList.add('active');
    }, opts);

    const endSwap = (e) => {
      if (this._swapId === null) return;
      if (this._findTouch(e.changedTouches, this._swapId)) {
        e.preventDefault();
        this._swapId = null;
        if (this._swapCode) {
          this._setKey(this._swapCode, false);
          this._swapCode = null;
        }
        this._swapBtn.classList.remove('active');
      }
    };
    this._on(this._swapBtn, 'touchend', endSwap, opts);
    this._on(this._swapBtn, 'touchcancel', endSwap, opts);

    // Pause / Menu button
    this._on(this._pauseBtn, 'touchstart', (e) => {
      e.preventDefault();
      const menu = this.ctx.peek?.('ui')?.menu;
      if (menu && !menu.isOpen && !menu.isPauseOpen) {
        menu.showPauseMenu();
      }
    }, opts);
  }

  _releaseAll() {
    this._resetStick();
    this._lookId = null;
    this._fireId = null;
    this._jumpId = null;
    this._reloadId = null;
    this._swapId = null;
    this._swapCode = null;
    this._touchAim.dx = 0;
    this._touchAim.dy = 0;
    this._touchButtons.fire = false;
    this._touchButtons.ads = false;
    this._touchButtons.firePressed = false;
    this._touchButtons.adsPressed = false;
    for (const code of Array.from(this._activeKeys)) {
      this._setKey(code, false);
    }
    this._fireBtn?.classList.remove('active');
    this._adsBtn?.classList.remove('active');
    this._jumpBtn?.classList.remove('active');
    this._reloadBtn?.classList.remove('active');
    this._swapBtn?.classList.remove('active');
  }

  update() {
    if (!this._root) return;
    const menu = this.ctx.peek?.('ui')?.menu;
    const buying = Boolean(this.ctx.peek?.('buy')?.open);
    const controlsOpen = Boolean(document.getElementById('ow-controls'));
    const player = this.ctx.peek?.('player');
    const hidden = Boolean((menu && (menu.isOpen || menu.isPauseOpen)) || buying || controlsOpen);

    if (hidden) {
      if (this._root.style.display !== 'none') {
        this._root.style.display = 'none';
        this._releaseAll();
      }
      return;
    }

    if (this._root.style.display !== 'block') {
      this._root.style.display = 'block';
    }

    if (player?.dead && this._touchButtons.ads) {
      this._touchButtons.ads = false;
      this._adsBtn?.classList.remove('active');
    }
  }

  dispose() {
    this._releaseAll();
    for (const off of this._unsubs) off();
    this._unsubs.length = 0;
    this._unhookInput();
    if (this._root) {
      this._root.remove();
      this._root = null;
    }
    if (this._style) {
      this._style.remove();
      this._style = null;
    }
  }
}

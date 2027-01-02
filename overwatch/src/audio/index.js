// audio/index.js — fully synthesized game audio via the Web Audio API.
//
// No sound files: weapon fire, reloads, impacts, footsteps and shell ticks are
// all generated from oscillators + noise buffers. A single master chain feeds a
// simple stereo panner, so every cue gets cheap positional panning from the
// camera. Deterministic-ish: everything is derived from ctx events; no state
// here is captured by the pixel gate (audio never touches pixels).

import * as THREE from 'three';

// shared scratch (no per-frame allocation)
const _pos = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _to = new THREE.Vector3();

export class AudioSystem {
  static id = 'audio';
  static deps = ['render'];

  init(ctx) {
    this.ctx = ctx;
    this.ac = null;
    this.master = null;
    this._noiseBuf = null;
    this._noiseSeq = 0;
    this._subs = [];

    // build the audio context lazily on first user gesture (autoplay policy)
    const kick = () => this._ensure();
    document.addEventListener('pointerdown', kick, { once: true });
    document.addEventListener('keydown', kick, { once: true });

    this._wire();
  }

  _ensure() {
    if (this.ac) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ac = new AC();
      this.master = this.ac.createGain();
      this.master.gain.value = this.ctx.config.volume ?? 0.8;
      // gentle bus compression keeps the added sub-bass thump from clipping
      const comp = this.ac.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 18;
      comp.ratio.value = 5;
      comp.attack.value = 0.003;
      comp.release.value = 0.18;
      this._comp = comp;
      this.master.connect(comp).connect(this.ac.destination);
      // 1-second shared white-noise buffer
      const len = this.ac.sampleRate;
      const buf = this.ac.createBuffer(1, len, this.ac.sampleRate);
      const d = buf.getChannelData(0);
      let seed = 0x9e3779b9;
      for (let i = 0; i < len; i++) {
        // xorshift-ish so noise is deterministic (no Math.random)
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        d[i] = ((seed >>> 0) / 4294967296) * 2 - 1;
      }
      this._noiseBuf = buf;
      if (this.ac.state === 'suspended') this.ac.resume();
    } catch {
      this.ac = null;
    }
  }

  _wire() {
    const e = this.ctx.events;
    this._subs.push(
      e.on('weapon:fire', (p) => this.gunshot(p && p.origin ? p.origin : null, p && p.weapon)),
      e.on('weapon:switch', () => this.reload('end')), // the click of a weapon coming up
      e.on('weapon:reload', (p) => this.reload(p.phase)),
      e.on('weapon:shell', (p) => this.shell(p.position)),
      e.on('bullet:impact', (p) => this.impact(p.surface, p.point)),
      e.on('bullet:tracer', (p) => this.tracer(p.from, p.to)),
      e.on('player:footstep', (p) => this.footstep(p.running, p.position)),
      // other shooters (AI soldiers, remote players): positioned gunfire/steps
      e.on('actor:fire', (p) => this.gunshot(p.origin, p.weapon)),
      // Bomb Defusal
      e.on('bomb:beep', (p) => this.bombBeep(p.position, p.urgent)),
      e.on('bomb:event', (p) => this.bombEvent(p.kind)),
      // grenades
      e.on('grenade:thrown', () => this._noise(0.12, 0.12, 1400, 1.2)),
      e.on('grenade:effect', (p) => this.grenade(p.type, p.position)),
      e.on('flash:blind', (p) => this._tone(3100, Math.min(4, p.duration), 'sine', 0.12)),
      e.on('actor:footstep', (p) => this.footstep(p.running, p.position)),
      e.on('player:land', (p) => this.land(p.velocity)),
      e.on('damage:taken', () => this.hurt()),
      e.on('actor:death', (p) => this.death(p.point)),
    );
  }

  // --- helpers ---

  // Returns { gain, pan } for a world position relative to the camera.
  _spatial(pos) {
    if (!this.ac) return { gain: 1, pan: 0 };
    const cam = this.ctx.camera;
    cam.getWorldPosition(_pos);
    _fwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
    _to.copy(pos || _pos).sub(_pos);
    const dist = _to.length();
    _to.normalize();
    const side = _to.dot(new THREE.Vector3(_fwd.z, 0, -_fwd.x)); // right vector
    const gain = Math.max(0, 1 - dist / 60);
    const pan = THREE.MathUtils.clamp(side * 0.9, -0.8, 0.8);
    return { gain, pan };
  }

  _connectOut(node, pan) {
    if (pan) {
      const p = this.ac.createStereoPanner();
      p.pan.value = pan;
      node.connect(p).connect(this.master);
    } else {
      node.connect(this.master);
    }
  }

  _tone(freq, dur, type = 'sine', vol = 0.3, when = 0, pan = 0) {
    if (!this.ac) return;
    const t = this.ac.currentTime + when;
    const o = this.ac.createOscillator();
    const g = this.ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(Math.max(0.0002, vol), t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    this._connectOut(g, pan);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  _sweepTone(freqStart, freqEnd, dur, type = 'sine', vol = 0.3, when = 0, pan = 0) {
    if (!this.ac) return;
    const t = this.ac.currentTime + when;
    const o = this.ac.createOscillator();
    const g = this.ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freqStart, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t + dur);
    g.gain.setValueAtTime(Math.max(0.0002, vol), t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    this._connectOut(g, pan);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  // Filtered noise burst with an optional filter sweep (lowpass boom, highpass
  // crack, bandpass metallic clack). All scheduled ahead of time.
  _burst(dur, vol, type, freqStart, freqEnd = 0, q = 1, when = 0, pan = 0) {
    if (!this.ac || !this._noiseBuf) return;
    const t = this.ac.currentTime + when;
    const src = this.ac.createBufferSource();
    src.buffer = this._noiseBuf;
    src.loop = true;
    const f = this.ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(Math.max(20, freqStart), t);
    if (freqEnd) f.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t + dur);
    const g = this.ac.createGain();
    g.gain.setValueAtTime(Math.max(0.0002, vol), t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g);
    this._connectOut(g, pan);
    const offset = (this._noiseSeq++ * 0.137) % 0.5;
    src.start(t, offset);
    src.stop(t + dur + 0.02);
  }

  _noise(dur, vol = 0.3, filterFreq = 1200, q = 1, when = 0, pan = 0) {
    if (!this.ac || !this._noiseBuf) return;
    const t = this.ac.currentTime + when;
    const src = this.ac.createBufferSource();
    src.buffer = this._noiseBuf;
    src.loop = true;
    const f = this.ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = filterFreq;
    f.Q.value = q;
    const g = this.ac.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g);
    if (pan) {
      const p = this.ac.createStereoPanner();
      p.pan.value = pan;
      g.connect(p).connect(this.master);
    } else {
      g.connect(this.master);
    }
    const offset = ((this._noiseSeq++ * 0.137) % 0.5);
    src.start(t, offset);
    src.stop(t + dur + 0.02);
  }

  // 0..1, from the settings menu
  setVolume(v) {
    this.ctx.config.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  // --- cues ---

  gunshot(origin, weapon = 'rifle') {
    if (!this.ac) return;
    const s = this._spatial(origin || this.ctx.camera.getWorldPosition(new THREE.Vector3()));
    // close/self shot is loud and centered; distant shots are panned + faint
    const dist = origin ? s.gain : 1;
    // each weapon's voice: length, body pitch and loudness relative to the rifle
    const v = GUN_VOICES[weapon] || GUN_VOICES.rifle;
    const vol = Math.max(0.3, dist) * v.vol;
    const pan = s.pan;

    // transient crack + shaped body boom
    this._noise(0.035 * v.len, vol * 0.55, 3200 * v.pitch, 2.2, 0, pan);
    this._burst(0.085 * v.len, vol * 0.55, 'lowpass', 1500 * v.pitch, 180 * v.pitch, 0.7, 0, pan);
    this._noise(0.09 * v.len, vol * 0.4, 900 * v.pitch, 0.8, 0, pan);
    this._tone(110 * v.pitch, 0.12 * v.len, 'sine', vol * 0.4, 0, pan);
    this._tone(180 * v.pitch, 0.06 * v.len, 'triangle', vol * 0.2, 0, pan);

    // sub-bass thump: deep sine + triangle drop under the report
    if (v.sub) {
      const subDur = 0.26 + 0.2 * v.sub;
      this._sweepTone(96 * v.pitch, 36, subDur, 'sine', vol * (0.35 + 0.55 * v.sub), 0, pan);
      this._sweepTone(54 * v.pitch, 26, subDur * 1.25, 'triangle', vol * 0.28 * v.sub, 0, pan);
      this._burst(subDur * 0.8, vol * 0.42 * v.sub, 'lowpass', 420 * v.pitch, 70, 0.9, 0, pan);
    }

    // mechanical bolt / slide tail
    if (weapon === 'heavy') {
      // big slide slams back, then snaps forward
      this._burst(0.032, vol * 0.26, 'bandpass', 2900, 1300, 4, 0.055, pan);
      this._tone(1350, 0.035, 'triangle', vol * 0.13, 0.055, pan);
      this._burst(0.04, vol * 0.2, 'bandpass', 2100, 900, 3.4, 0.115, pan);
      this._tone(760, 0.045, 'square', vol * 0.085, 0.115, pan);
      this._noise(0.02, vol * 0.12, 5200, 3, 0.145, pan);
    } else if (weapon === 'sniper') {
      // bolt-action cycle: lift, pull back, slam forward, metallic ring
      this._burst(0.045, vol * 0.24, 'bandpass', 2300, 1100, 4.5, 0.12, pan);
      this._tone(1100, 0.05, 'triangle', vol * 0.11, 0.12, pan);
      this._burst(0.05, vol * 0.2, 'bandpass', 1500, 700, 3.2, 0.22, pan);
      this._tone(420, 0.07, 'square', vol * 0.08, 0.22, pan);
      this._burst(0.04, vol * 0.26, 'bandpass', 2600, 1000, 4, 0.33, pan);
      this._tone(1450, 0.05, 'triangle', vol * 0.12, 0.33, pan);
      this._noise(0.09, vol * 0.1, 3600, 5, 0.37, pan);
    } else if (v.bolt) {
      this._burst(0.03, vol * 0.18, 'bandpass', 2500, 1200, 3.5, v.bolt, pan);
      this._tone(1200 * v.pitch, 0.03, 'triangle', vol * 0.08, v.bolt, pan);
    }
  }

  bombBeep(position, urgent) {
    if (!this.ac) return;
    const s = this._spatial(position);
    this._tone(urgent ? 2100 : 1700, 0.07, 'square', Math.max(0.05, s.gain) * 0.22);
  }

  // 1 planted, 2 defused, 3 exploded (protocol BOMBEV_*)
  bombEvent(kind) {
    if (!this.ac) return;
    if (kind === 1) {
      for (let i = 0; i < 3; i++) this._tone(1500, 0.06, 'square', 0.18, i * 0.12);
    } else if (kind === 2) {
      this._tone(880, 0.12, 'sine', 0.25);
      this._tone(1320, 0.18, 'sine', 0.22, 0.12);
    } else if (kind === 3) {
      this._noise(1.6, 1.0, 180, 0.6);
      this._noise(0.5, 0.7, 900, 0.8);
      this._tone(48, 1.2, 'sine', 0.9);
    }
  }

  grenade(type, position) {
    if (!this.ac) return;
    const s = this._spatial(position);
    const g = Math.max(0.15, s.gain);
    if (type === 'he') {
      this._noise(0.7, 0.9 * g, 260, 0.7, 0, s.pan);
      this._tone(55, 0.5, 'sine', 0.6 * g);
    } else if (type === 'flash') {
      this._noise(0.25, 0.9 * g, 2600, 1.5, 0, s.pan);
      this._tone(160, 0.12, 'square', 0.3 * g);
    } else {
      this._noise(2.2, 0.35 * g, 700, 0.5, 0, s.pan); // the hiss of a smoke
    }
  }

  reload(phase) {
    if (!this.ac) return;
    if (phase === 'magout') {
      this._noise(0.04, 0.3, 2400, 2);
      this._tone(600, 0.05, 'square', 0.12);
    } else if (phase === 'magin') {
      this._noise(0.05, 0.35, 1800, 1.5);
      this._tone(400, 0.07, 'square', 0.15, 0.02);
    } else if (phase === 'end') {
      this._noise(0.03, 0.25, 3500, 2);
    }
  }

  shell(pos) {
    if (!this.ac) return;
    const s = this._spatial(pos);
    for (let i = 0; i < 2; i++) this._tone(2200 + i * 800, 0.03, 'triangle', 0.08 * s.gain, i * 0.02);
  }

  impact(surface, point) {
    if (!this.ac) return;
    const s = this._spatial(point);
    const g = Math.max(0.2, s.gain);
    const freq = { metal: 2600, concrete: 500, wood: 900, glass: 4200, dirt: 300, sand: 250, flesh: 350, fabric: 600, rubber: 300, plaster: 700 }[surface] || 600;
    this._noise(0.06, g * 0.4, freq, surface === 'metal' ? 4 : 1, 0, s.pan);
    if (surface === 'metal') this._tone(1800, 0.08, 'triangle', g * 0.25);
    if (surface === 'glass') this._tone(5200, 0.1, 'sine', g * 0.15);
    if (surface === 'flesh') this._noise(0.1, g * 0.35, 220, 1);
  }

  tracer(from, to) {
    if (!this.ac) return;
    const s = this._spatial(from);
    if (s.gain < 0.05) return;
    this._noise(0.04, s.gain * 0.08, 2500, 3, 0, s.pan);
  }

  footstep(running, pos) {
    if (!this.ac) return;
    const s = this._spatial(pos);
    this._noise(0.05, (running ? 0.16 : 0.1) * s.gain, 220, 0.8, 0, s.pan);
  }

  land(velocity) {
    if (!this.ac) return;
    const k = Math.min(1, velocity / 10);
    this._noise(0.12, 0.25 * k, 180, 0.7);
    this._tone(70, 0.15, 'sine', 0.3 * k);
  }

  hurt() {
    if (!this.ac) return;
    this._noise(0.12, 0.3, 300, 1);
    this._tone(140, 0.12, 'sawtooth', 0.12);
  }

  death(point) {
    if (!this.ac) return;
    const s = this._spatial(point);
    this._noise(0.25, 0.4 * s.gain, 250, 0.8, 0, s.pan);
    this._tone(90, 0.3, 'sine', 0.3 * s.gain);
    this._noise(0.08, 0.2 * s.gain, 4000, 2, 0.05, s.pan);
  }

  dispose() {
    for (const off of this._subs) off();
    this._subs.length = 0;
    if (this.ac) {
      try {
        this.ac.close();
      } catch {
        /* ignore */
      }
      this.ac = null;
    }
  }
}

const GUN_VOICES = {
  pistol: { len: 0.7, pitch: 1.35, vol: 0.75, sub: 0.18, bolt: 0.05 },
  heavy: { len: 1.1, pitch: 0.85, vol: 1.15, sub: 1.0, bolt: 0.06 },
  smg: { len: 0.75, pitch: 1.2, vol: 0.8, sub: 0.12, bolt: 0.03 },
  rifle: { len: 1, pitch: 1, vol: 1, sub: 0.38, bolt: 0.035 },
  sniper: { len: 1.8, pitch: 0.7, vol: 1.4, sub: 1.3, bolt: 0.12 },
};

// sky/index.js — the sky system.
//
// Owns: physical sky dome (gradient + sun/moon disc), the sun directional
// light, a hemisphere fill, PMREM environment map for IBL reflections, and the
// exponential fog. Time of day is a preset; every value is physically
// plausible (real albedo, candela-ish intensities, exposure-driven).

import * as THREE from 'three';

const SKY_VERT = /* glsl */ `
varying vec3 vWorldPos;
void main() {
  vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SKY_FRAG = /* glsl */ `
uniform vec3 sunDir;
uniform vec3 sunColor;
uniform vec3 zenithColor;
uniform vec3 horizonColor;
uniform vec3 groundColor;
varying vec3 vWorldPos;

void main() {
  vec3 dir = normalize(vWorldPos);
  float h = clamp(dir.y, -1.0, 1.0);
  float sunAmt = pow(max(dot(dir, sunDir), 0.0), 2400.0);
  float sunHalo = pow(max(dot(dir, sunDir), 0.0), 22.0);
  // Rayleigh-ish gradient: deep zenith, atmospheric horizon
  vec3 sky = mix(horizonColor, zenithColor, pow(clamp(h, 0.0, 1.0), 0.52));
  // subtle horizon atmospheric band
  sky += horizonColor * exp(-abs(h) * 8.0) * 0.08;
  // warm scattering near the sun
  float sunWarm = pow(max(dot(dir, sunDir), 0.0), 6.0);
  sky += sunColor * sunWarm * 0.1;
  // sun disc + halo
  sky += sunColor * sunAmt * 40.0;
  sky += sunColor * sunHalo * 0.16;
  // below the horizon: ground haze falloff
  if (h < 0.0) {
    sky = mix(horizonColor * 0.5, groundColor, clamp(-h * 2.4, 0.0, 1.0));
  }
  gl_FragColor = vec4(sky, 1.0);
}`;

const TIMES = {
  day: {
    sunElev: 0.62,
    sunAz: 2.5,
    sunColor: 0xfff2dc,
    sunIntensity: 3.7,
    zenith: 0x2c4b8c,
    horizon: 0xb9d1e6,
    ground: 0x342d28,
    fog: 0xaec7de,
    fogDensity: 0.004,
    hemiSky: 0x9cbbe0,
    hemiGround: 0x342d28,
    hemiIntensity: 0.38,
    fillIntensity: 0.18,
    envIntensity: 0.62,
    exposure: 0.98,
  },
  golden: {
    sunElev: 0.24,
    sunAz: 2.9,
    sunColor: 0xffa858,
    sunIntensity: 3.15,
    zenith: 0x1e3568,
    horizon: 0xe89658,
    ground: 0x2e2620,
    fog: 0xc98b63,
    fogDensity: 0.0046,
    hemiSky: 0x7c92b8,
    hemiGround: 0x28211c,
    hemiIntensity: 0.34,
    fillIntensity: 0.14,
    envIntensity: 0.6,
    exposure: 1.0,
  },
  dusk: {
    sunElev: -0.06,
    sunAz: 3.2,
    sunColor: 0xff7a3c,
    sunIntensity: 1.85,
    zenith: 0x101733,
    horizon: 0xc85538,
    ground: 0x1c171a,
    fog: 0x8c473e,
    fogDensity: 0.0058,
    hemiSky: 0x3d4878,
    hemiGround: 0x161318,
    hemiIntensity: 0.26,
    fillIntensity: 0.1,
    envIntensity: 0.58,
    exposure: 1.15,
  },
  night: {
    sunElev: -0.42,
    sunAz: 1.2,
    sunColor: 0x7fa4cc,
    sunIntensity: 0.78,
    zenith: 0x04060d,
    horizon: 0x0a101d,
    ground: 0x07080d,
    fog: 0x080c16,
    fogDensity: 0.0072,
    hemiSky: 0x18243d,
    hemiGround: 0x07080d,
    hemiIntensity: 0.18,
    fillIntensity: 0.06,
    envIntensity: 0.55,
    exposure: 1.32,
  },
};

export class SkySystem {
  static id = 'sky';
  static deps = ['render'];

  init(ctx) {
    this.ctx = ctx;
    this.r = ctx.get('render');
    const t = TIMES[ctx.config.timeOfDay] || TIMES.golden;
    this.time = t;

    const elev = t.sunElev;
    const az = t.sunAz;
    this.sunDir = new THREE.Vector3(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev)).normalize();

    // --- sun directional light (shadow caster) ---
    this.sun = new THREE.DirectionalLight(new THREE.Color(t.sunColor), t.sunIntensity);
    this.sun.position.copy(this.sunDir).multiplyScalar(120);
    this.sun.target.position.set(0, 0, 0);
    this.sun.castShadow = true;
    const shadow = this.sun.shadow;
    shadow.mapSize.set(ctx.config.q.shadowMapSize, ctx.config.q.shadowMapSize);
    shadow.camera.near = 5;
    shadow.camera.far = 320;
    shadow.camera.left = -55;
    shadow.camera.right = 55;
    shadow.camera.top = 55;
    shadow.camera.bottom = -55;
    shadow.bias = -0.00045;
    shadow.normalBias = 0.035;
    ctx.scene.add(this.sun);
    ctx.scene.add(this.sun.target);

    // --- fill + hemisphere (key / fill / rim separation) ---
    // Anti-sun fill uses cool sky hue (hemiSky) for warm-key / cool-shadow contrast
    this.fill = new THREE.DirectionalLight(new THREE.Color(t.hemiSky), t.fillIntensity);
    this.fill.position.copy(this.sunDir).multiplyScalar(-1).multiplyScalar(60);
    this.fill.position.y = Math.max(6, this.fill.position.y);
    this.fill.target.position.set(0, 0, 0);
    ctx.scene.add(this.fill);
    ctx.scene.add(this.fill.target);

    this.hemi = new THREE.HemisphereLight(new THREE.Color(t.hemiSky), new THREE.Color(t.hemiGround), t.hemiIntensity);
    ctx.scene.add(this.hemi);

    // --- sky dome ---
    const skyMat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms: {
        sunDir: { value: this.sunDir.clone() },
        sunColor: { value: new THREE.Color(t.sunColor) },
        zenithColor: { value: new THREE.Color(t.zenith) },
        horizonColor: { value: new THREE.Color(t.horizon) },
        groundColor: { value: new THREE.Color(t.ground) },
      },
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(880, 40, 20), skyMat);
    this.dome.userData.owNoShadow = true;
    this.dome.userData.owNoPrepass = true;
    this.dome.renderOrder = -1000;
    this.dome.frustumCulled = false;
    ctx.scene.add(this.dome);
    this._skyMat = skyMat;

    // --- PMREM environment map for IBL ---
    this._buildEnv();
    ctx.scene.environmentIntensity = t.envIntensity ?? 0.62;

    // --- fog ---
    this.fog = new THREE.FogExp2(new THREE.Color(t.fog), t.fogDensity);
    ctx.scene.fog = this.fog;

    // exposure is part of the shared config the composite reads each frame
    ctx.config.exposure = t.exposure;

    // --- volumetric-style dust motes in golden hour / sunlit shafts ---
    this._dustMotes = null;
    this._dustMat = null;
    if (ctx.config.timeOfDay === 'golden' || ctx.config.timeOfDay === 'day') {
      this._buildDustMotes(ctx);
    }
  }

  _buildDustMotes(ctx) {
    const rng = ctx.rng.fork(0xd057);
    const budget = ctx.config.q.particleBudget ?? 1024;
    const count = budget >= 2000 ? 320 : 180;
    const pos = new Float32Array(count * 3);
    const phase = new Float32Array(count);
    const scale = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (rng.nextFloat() - 0.5) * 64;
      pos[i * 3 + 1] = 0.6 + rng.nextFloat() * 14;
      pos[i * 3 + 2] = (rng.nextFloat() - 0.5) * 64;
      phase[i] = rng.nextFloat() * Math.PI * 2;
      scale[i] = 0.6 + rng.nextFloat() * 0.9;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    geo.setAttribute('aScale', new THREE.BufferAttribute(scale, 1));

    const isGolden = ctx.config.timeOfDay === 'golden';
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(isGolden ? 0xffcf88 : 0xfff5e0) },
        uSunDir: { value: this.sunDir.clone() },
        uOpacity: { value: isGolden ? 0.55 : 0.25 },
      },
      vertexShader: /* glsl */ `
        attribute float aPhase;
        attribute float aScale;
        uniform float uTime;
        uniform vec3 uSunDir;
        varying float vAlpha;
        void main() {
          vec3 p = position;
          p.x += sin(uTime * 0.35 + aPhase) * 0.85;
          p.y += mod(uTime * 0.14 + aPhase, 3.0) - 1.5;
          p.z += cos(uTime * 0.31 + aPhase * 1.3) * 0.85;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          float dist = max(1.0, -mv.z);
          vec3 viewDir = normalize(cameraPosition - p);
          // forward-scattering boost when looking toward sun shafts
          float shaft = pow(max(dot(-viewDir, uSunDir), 0.0), 3.0);
          float shimmer = 0.55 + 0.45 * sin(uTime * 1.8 + aPhase * 3.0);
          vAlpha = shimmer * (0.35 + 0.65 * shaft) * smoothstep(55.0, 6.0, dist);
          gl_PointSize = clamp((16.0 * aScale) / dist, 1.5, 6.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying float vAlpha;
        void main() {
          vec2 d = gl_PointCoord - vec2(0.5);
          float r2 = dot(d, d);
          if (r2 > 0.25) discard;
          float soft = pow(1.0 - r2 * 4.0, 1.8);
          gl_FragColor = vec4(uColor, soft * vAlpha * uOpacity);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this._dustMotes = new THREE.Points(geo, mat);
    this._dustMotes.frustumCulled = false;
    this._dustMotes.renderOrder = 10;
    this._dustMat = mat;
    ctx.scene.add(this._dustMotes);
  }

  _buildEnv() {
    const envScene = new THREE.Scene();
    const envMat = this._skyMat.clone();
    envScene.add(new THREE.Mesh(new THREE.SphereGeometry(100, 24, 12), envMat));
    // a bright sun for specular highlights
    const sunMesh = new THREE.Mesh(
      new THREE.SphereGeometry(6, 12, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(this.time.sunColor).multiplyScalar(6) }),
    );
    sunMesh.position.copy(this.sunDir).multiplyScalar(95);
    envScene.add(sunMesh);

    const pmrem = new THREE.PMREMGenerator(this.r.renderer);
    pmrem.compileEquirectangularShader();
    const envRT = pmrem.fromScene(envScene, 0.04, 0.1, 200);
    this.envRT = envRT;
    this.r.setEnvMap(envRT.texture);
    pmrem.dispose();
    envMat.dispose();
    sunMesh.material.dispose();
  }

  update(dt, ctx) {
    if (this._dustMat && !ctx.config.shot) {
      this._dustMat.uniforms.uTime.value = ctx.time.elapsed;
    }
  }

  dispose() {
    if (this._dustMotes) {
      this.ctx.scene.remove(this._dustMotes);
      this._dustMotes.geometry.dispose();
      this._dustMat.dispose();
    }
    this._skyMat.dispose();
    this.dome.geometry.dispose();
    if (this.envRT) this.envRT.dispose();
    this.sun.dispose();
    this.fill.dispose();
    this.hemi.dispose();
  }
}

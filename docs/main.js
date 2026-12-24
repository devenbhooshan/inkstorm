// Ink Storm — host page. The simulation lives in inkstorm.wasm (written in Blood);
// this file only draws the particles, plays sound, and handles input.
import { jsStep } from "./sim_js.js";

const params = new URLSearchParams(location.search);
const DEMO = params.has("demo");
const RECORD = params.has("record");
const COUNTS = [1_000_000, 2_000_000, 4_000_000, 8_000_000];   // keys 1–4
const LADDER = [250_000, 500_000, 1_000_000, 2_000_000, 4_000_000, 8_000_000];
// Phones and tablets: fewer particles, fewer pixels. Everything else adapts at runtime.
const MOBILE = params.has("mobile") || matchMedia("(pointer: coarse)").matches || Math.min(screen.width, screen.height) < 600;
const BLOOD_RED = "#dc1f3a";
const JS_YELLOW = "#f2d73b";
const GAIN = +(params.get("gain") || 1);

const glCanvas = document.getElementById("gl");
const hudCanvas = document.getElementById("hud");
const fail = (msg) => { const f = document.getElementById("fail"); f.style.display = "grid"; f.textContent = msg; throw new Error(msg); };

// ───────────────────────── wasm (Blood) ─────────────────────────
const wasm = await WebAssembly.instantiateStreaming(fetch("inkstorm.wasm"), {}).catch(() => fail("Could not load inkstorm.wasm"));
const W = wasm.instance.exports;
W.__wasm_call_ctors?.();

const state = {
  n: 0, base: 0, bytes: 0,
  px: null, py: null, vx: null, vy: null, all: null,
  engine: "blood",                 // "blood" | "js"
  frame: 0, t: 0,
  aspect: 16 / 9,
  mouse: { x: -10, y: -10, vx: 0, vy: 0, down: false, seen: false, lastMove: 0 },
  blast: 0,
  simMs: { blood: [], js: [] },    // recent samples at current n
  history: [],                     // [{ms, engine}] for the sparkline
  fps: 60, lastFrame: performance.now(),
  sound: true, interacted: false, hintAlpha: 1, toast: null,
};

function views() {
  const buf = W.memory.buffer, n = state.n, b = state.base;
  state.px = new Float32Array(buf, b, n);
  state.py = new Float32Array(buf, b + 4 * n, n);
  state.vx = new Float32Array(buf, b + 8 * n, n);
  state.vy = new Float32Array(buf, b + 12 * n, n);
  state.all = new Float32Array(buf, b, 4 * n);
}

function setCount(n, budget = 1.2e8) {
  if (state.base) W.blood_free(state.base, state.bytes);
  state.n = n;
  state.bytes = 16 * n;
  state.base = W.blood_alloc(state.bytes, 16) >>> 0;
  if (!state.base) fail("Out of memory for " + n.toLocaleString() + " particles");
  views();
  state.simMs = { blood: [], js: [] };
  // warm-up so the veins already exist: a budget of particle-steps, so big counts don't freeze
  const steps = Math.round(Math.min(150, budget / n / (MOBILE ? 4 : 1)));
  bloom(state.aspect / 2, 0.5, Math.max(20, steps));
  governor.reset();
  allocGpu();
}

// The opening "ink drop": everything starts in a small disc and bursts outward.
function bloom(cx = state.aspect / 2, cy = 0.5, prewarm = 0) {
  const { n, px, py, vx, vy } = state;
  let s = 0x9e3779b9;
  const rnd = () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 4294967296);
  // Most of the ink starts as an even wash; let it settle into veins before the first frame.
  if (prewarm) {
    for (let i = 0; i < n; i++) { px[i] = rnd() * state.aspect; py[i] = rnd(); vx[i] = 0; vy[i] = 0; }
  }
  const b = state.base;
  for (let k = 0; k < prewarm; k++) W.ink_step(b, n, b + 4 * n, n, b + 8 * n, n, b + 12 * n, n, state.t - (prewarm - k) / 60, 1 / 60, state.aspect, -10, -10, 0, 0, 0);
  for (let i = 0; i < n; i += 4) {
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * 0.03;
    const sp = 0.25 + rnd() * 0.9 + 1.2 * Math.pow(rnd(), 6);
    px[i] = cx + Math.cos(a) * r; py[i] = cy + Math.sin(a) * r;
    // a little spin makes the burst curl into arms
    vx[i] = Math.cos(a) * sp - Math.sin(a) * sp * 0.35;
    vy[i] = Math.sin(a) * sp + Math.cos(a) * sp * 0.35;
  }
}

function stepSim(dt) {
  const m = state.mouse;
  const args = [state.t, dt, state.aspect, m.x, m.y, m.vx, m.vy, state.blast];
  const t0 = performance.now();
  if (state.engine === "blood") {
    const { base: b, n } = state;
    W.ink_step(b, n, b + 4 * n, n, b + 8 * n, n, b + 12 * n, n, ...args);
  } else {
    jsStep(state.px, state.py, state.vx, state.vy, ...args);
  }
  const ms = performance.now() - t0;
  if (DEMO && demoSec > 2) demoStats[state.engine].ms.push(ms);
  const arr = state.simMs[state.engine];
  arr.push(ms); if (arr.length > 900) arr.shift();
  state.history.push({ ms, engine: state.engine }); if (state.history.length > 180) state.history.shift();
}

const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// ───────────────────────── WebGL2 ─────────────────────────
const gl = glCanvas.getContext("webgl2", { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false })
  || fail("Ink Storm needs WebGL2.");
// Float targets give clean trails; devices without them fall back to 8-bit (slight ghosting).
const FLOAT_RT = !params.has("rgba8") && !!gl.getExtension("EXT_color_buffer_float");
gl.getExtension("EXT_float_blend");

function shader(type, src) {
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail(gl.getShaderInfoLog(s));
  return s;
}
function program(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) fail(gl.getProgramInfoLog(p));
  return p;
}

const particleProg = program(`#version 300 es
layout(location=0) in float ax; layout(location=1) in float ay;
layout(location=2) in float avx; layout(location=3) in float avy;
uniform float aspect, intensity, psize, portrait;
out vec3 col;
vec3 ink(float s) {               // slow: deep crimson → blood red → ember → white-hot
  vec3 c = mix(vec3(0.20,0.008,0.03), vec3(0.86,0.12,0.23), smoothstep(0.0, 0.35, s));
  c = mix(c, vec3(1.0,0.45,0.22), smoothstep(0.35, 1.1, s));
  return mix(c, vec3(1.0,0.92,0.85), smoothstep(1.1, 2.6, s));
}
void main() {
  float s = length(vec2(avx, avy));
  col = ink(s) * intensity * (0.55 + 0.45 * smoothstep(0.0, 1.5, s));
  // the simulation is always landscape; on a portrait screen it's drawn rotated 90°
  vec2 sp = portrait > 0.5 ? vec2(1.0 - ay, ax / aspect) : vec2(ax / aspect, ay);
  gl_Position = vec4(sp.x * 2.0 - 1.0, 1.0 - sp.y * 2.0, 0.0, 1.0);
  gl_PointSize = psize;
}`, `#version 300 es
precision mediump float;
in vec3 col; out vec4 o;
void main() { o = vec4(col, 1.0); }`);

const quadVS = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
out vec2 uv;
void main() { uv = P[gl_VertexID] * 0.5 + 0.5; gl_Position = vec4(P[gl_VertexID], 0, 1); }`;

const fadeProg = program(quadVS, `#version 300 es
precision mediump float;
uniform float keep; out vec4 o;
void main() { o = vec4(0.0, 0.0, 0.0, 1.0 - keep); }`);

const presentProg = program(quadVS, `#version 300 es
precision highp float;
in vec2 uv; uniform sampler2D acc; uniform vec2 res; uniform float exposure;
out vec4 o;
void main() {
  vec3 c = texture(acc, uv).rgb;
  vec3 glow = textureLod(acc, uv, 3.0).rgb * 0.9 + textureLod(acc, uv, 5.0).rgb * 1.1 + textureLod(acc, uv, 7.0).rgb * 0.8;
  vec3 hdr = (c + glow * 0.3) * exposure;
  vec3 m = 1.0 - exp(-hdr);                         // soft filmic shoulder
  vec2 q = uv - 0.5; q.x *= res.x / res.y;
  m *= 1.0 - 0.35 * dot(q, q);                     // vignette
  m += vec3(0.012, 0.004, 0.006);                  // ink-black, not pure black
  float g = fract(sin(dot(uv * res, vec2(12.9898, 78.233))) * 43758.5453);
  o = vec4(m + (g - 0.5) / 255.0, 1.0);            // dither out banding
}`);

const vao = gl.createVertexArray();
const quadVao = gl.createVertexArray();
const vbo = gl.createBuffer();
let accTex = null, accFbo = null, accW = 0, accH = 0;

function allocGpu() {
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, state.bytes, gl.STREAM_DRAW);
  for (let k = 0; k < 4; k++) {
    gl.enableVertexAttribArray(k);
    gl.vertexAttribPointer(k, 1, gl.FLOAT, false, 0, 4 * state.n * k);
  }
  gl.bindVertexArray(null);
}

function allocTargets(w, h) {
  if (accTex) { gl.deleteTexture(accTex); gl.deleteFramebuffer(accFbo); }
  accW = w; accH = h;
  accTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, accTex);
  const levels = 1 + Math.floor(Math.log2(Math.max(w, h)));
  gl.texStorage2D(gl.TEXTURE_2D, levels, FLOAT_RT ? gl.RGBA16F : gl.RGBA8, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  accFbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, accFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, accTex, 0);
  gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

function render() {
  const { n } = state;
  gl.bindFramebuffer(gl.FRAMEBUFFER, accFbo);
  gl.viewport(0, 0, accW, accH);
  gl.enable(gl.BLEND);
  // trails: fade what's there a little
  gl.useProgram(fadeProg);
  gl.uniform1f(gl.getUniformLocation(fadeProg, "keep"), FLOAT_RT ? 0.86 : 0.8);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.bindVertexArray(quadVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
  // particles: additive ink
  gl.useProgram(particleProg);
  // Same overall brightness at any resolution and particle count: total light ∝ pixels / particles.
  const psize = accH > 1300 ? 2 : 1;
  const pixelsPerParticle = (accW * accH) / (psize * psize) / n;
  gl.uniform1f(gl.getUniformLocation(particleProg, "aspect"), state.aspect);
  gl.uniform1f(gl.getUniformLocation(particleProg, "portrait"), state.portrait ? 1 : 0);
  gl.uniform1f(gl.getUniformLocation(particleProg, "intensity"), GAIN * 0.034 * Math.pow(pixelsPerParticle, 0.85));
  gl.uniform1f(gl.getUniformLocation(particleProg, "psize"), psize);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, state.all);
  gl.drawArrays(gl.POINTS, 0, n);
  gl.disable(gl.BLEND);
  // glow mips + present
  gl.bindTexture(gl.TEXTURE_2D, accTex);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  gl.useProgram(presentProg);
  gl.uniform1i(gl.getUniformLocation(presentProg, "acc"), 0);
  gl.uniform2f(gl.getUniformLocation(presentProg, "res"), glCanvas.width, glCanvas.height);
  gl.uniform1f(gl.getUniformLocation(presentProg, "exposure"), 1.15);
  gl.bindVertexArray(quadVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ───────────────────────── sizing ─────────────────────────
let cssW = 0, cssH = 0, hudScale = 1;
function resize() {
  if (RECORD) { cssW = 1280; cssH = 720; }       // fixed 1080p recording, HUD laid out at 720p
  else { cssW = innerWidth; cssH = innerHeight; }
  const dpr = RECORD ? 1.5 : Math.min(devicePixelRatio || 1, MOBILE ? 1.5 : 2);
  const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
  glCanvas.width = w; glCanvas.height = h;
  hudCanvas.width = w; hudCanvas.height = h;
  hudScale = dpr;
  // Simulate in landscape so a tall phone screen gets the same density and structure.
  state.portrait = cssH > cssW;
  state.aspect = state.portrait ? cssH / cssW : cssW / cssH;
  allocTargets(w, h);
}
addEventListener("resize", () => { if (!RECORD) resize(); });

// ───────────────────────── input ─────────────────────────
function toDomain(e) {
  const r = glCanvas.getBoundingClientRect();
  const sx = (e.clientX - r.left) / r.width, sy = (e.clientY - r.top) / r.height;
  return state.portrait ? [sy * state.aspect, 1 - sx] : [sx * state.aspect, sy];
}
function pointerAt(x, y, now) {
  const m = state.mouse;
  if (m.seen) {
    const dt = Math.max(1, now - m.lastMove) / 1000;
    const k = 0.35;
    m.vx = m.vx * (1 - k) + Math.max(-4, Math.min(4, (x - m.x) / dt)) * k;
    m.vy = m.vy * (1 - k) + Math.max(-4, Math.min(4, (y - m.y) / dt)) * k;
  }
  m.x = x; m.y = y; m.seen = true; m.lastMove = now;
}
function press() { state.mouse.down = true; audio.start(); }
function release() { if (state.mouse.down) { state.mouse.down = false; state.blast = 34; audio.burst(); } }

if (!DEMO) {
  glCanvas.addEventListener("pointermove", (e) => { const [x, y] = toDomain(e); pointerAt(x, y, performance.now()); state.interacted = true; });
  glCanvas.addEventListener("pointerdown", (e) => {
    if (onPill(e) || onCount(e)) return;
    glCanvas.setPointerCapture(e.pointerId); const [x, y] = toDomain(e); pointerAt(x, y, performance.now()); press();
  });
  addEventListener("pointerup", release);
  addEventListener("pointercancel", release);
  addEventListener("keydown", (e) => {
    audio.start();
    if (e.code === "Space") { e.preventDefault(); toggleEngine(); }
    else if (/^Digit[1-4]$/.test(e.code)) { governor.manual = true; setCount(COUNTS[+e.code.slice(5) - 1]); }
    else if (e.code === "KeyM") { state.sound = !state.sound; audio.mute(!state.sound); }
    else if (e.code === "KeyR") bloom(state.mouse.seen ? state.mouse.x : state.aspect / 2, state.mouse.seen ? state.mouse.y : 0.5);
  });
  hudCanvas.style.pointerEvents = "none";
  // the engine pill is clickable
  glCanvas.addEventListener("click", (e) => {
    if (onPill(e)) { audio.start(); toggleEngine(); }
    else if (onCount(e)) { audio.start(); nextCount(); }
  });
}

function hit(e, p) {
  const r = glCanvas.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  return !!p && x >= p.x - 8 && x <= p.x + p.w + 8 && y >= p.y - 8 && y <= p.y + p.h + 8;
}
const onPill = (e) => hit(e, pillRect);
const onCount = (e) => hit(e, countRect);

// Cycle 500k → 1M → 2M → 4M (→ 8M on desktop) → back to the smallest.
function nextCount() {
  const ladder = LADDER.filter((n) => n >= 500_000 && n <= (MOBILE ? 4_000_000 : 8_000_000));
  const i = ladder.indexOf(state.n);
  governor.manual = true;
  setCount(ladder[(i + 1) % ladder.length]);
}

// If Blood can't hold ~50 fps on this device, drop to the next smaller particle count.
// Never while JavaScript runs (its slowdown is the point), and never in the scripted demo.
const governor = {
  frames: [], manual: params.has("n"), skip: 0,
  reset() { this.frames = []; this.skip = 45; },
  tick(dt) {
    if (this.manual || DEMO || state.engine !== "blood") { this.frames = []; return; }
    if (this.skip > 0) { this.skip--; return; }
    this.frames.push(dt); if (this.frames.length < 60) return;
    const med = median(this.frames); this.frames = [];
    const i = LADDER.indexOf(state.n);
    if (med > 1 / 48 && i > 0) setCount(LADDER[i - 1]);
  },
};

function toggleEngine() {
  state.engine = state.engine === "blood" ? "js" : "blood";
  audio.click(state.engine);
  const b = median(state.simMs.blood), j = median(state.simMs.js);
  state.toast = state.engine === "js"
    ? { text: "JavaScript", sub: "same simulation, same browser", color: JS_YELLOW, t0: performance.now() }
    : { text: "Blood", sub: isNaN(j) ? "compiled to WebAssembly" : null, color: BLOOD_RED, t0: performance.now() };
}

// ───────────────────────── sound ─────────────────────────
// Wind (filtered noise) that follows how fast the ink moves, a low drone, a rising
// tone while you gather, and a thump + rush when you let go.
const audio = (() => {
  let ctx = null, master, windGain, windFilter, droneGain, droneFilter, gatherOsc, gatherGain, recDest = null;
  function noiseBuffer(sec) {
    const b = ctx.createBuffer(1, ctx.sampleRate * sec, ctx.sampleRate), d = b.getChannelData(0);
    let p = 0; for (let i = 0; i < d.length; i++) { const w = Math.random() * 2 - 1; p = p * 0.6 + w * 0.4; d[i] = p; }
    return b;
  }
  return {
    get ctx() { return ctx; },
    start() {
      if (ctx) { ctx.resume(); return; }
      ctx = new AudioContext();
      master = ctx.createGain(); master.gain.value = state.sound ? 0.9 : 0;
      const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -18; comp.ratio.value = 4;
      master.connect(comp); comp.connect(ctx.destination);
      if (RECORD) { recDest = ctx.createMediaStreamDestination(); comp.connect(recDest); }
      const noise = ctx.createBufferSource(); noise.buffer = noiseBuffer(4); noise.loop = true;
      windFilter = ctx.createBiquadFilter(); windFilter.type = "bandpass"; windFilter.Q.value = 0.9; windFilter.frequency.value = 300;
      windGain = ctx.createGain(); windGain.gain.value = 0;
      noise.connect(windFilter); windFilter.connect(windGain); windGain.connect(master); noise.start();
      droneFilter = ctx.createBiquadFilter(); droneFilter.type = "lowpass"; droneFilter.frequency.value = 220; droneFilter.Q.value = 3;
      droneGain = ctx.createGain(); droneGain.gain.value = 0.0;
      for (const [f, det] of [[55, -6], [55, 7], [82.4, 0], [110, 3]]) {
        const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = f; o.detune.value = det;
        o.connect(droneFilter); o.start();
      }
      droneFilter.connect(droneGain); droneGain.connect(master);
      gatherOsc = ctx.createOscillator(); gatherOsc.type = "triangle"; gatherOsc.frequency.value = 110;
      gatherGain = ctx.createGain(); gatherGain.gain.value = 0;
      gatherOsc.connect(gatherGain); gatherGain.connect(master); gatherOsc.start();
      droneGain.gain.setTargetAtTime(0.07, ctx.currentTime, 1.5);
    },
    update(energy, gathering, gatherT) {
      if (!ctx) return;
      const now = ctx.currentTime;
      windGain.gain.setTargetAtTime(0.04 + Math.min(0.5, energy * 0.55), now, 0.08);
      windFilter.frequency.setTargetAtTime(220 + Math.min(3200, energy * 2600), now, 0.08);
      droneFilter.frequency.setTargetAtTime(160 + Math.min(1400, energy * 700), now, 0.2);
      gatherGain.gain.setTargetAtTime(gathering ? 0.06 : 0, now, gathering ? 0.25 : 0.05);
      if (gathering) gatherOsc.frequency.setTargetAtTime(110 * Math.pow(2, Math.min(2.5, gatherT * 0.9)), now, 0.15);
    },
    burst() {
      if (!ctx) return;
      const now = ctx.currentTime;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.setValueAtTime(140, now); o.frequency.exponentialRampToValueAtTime(32, now + 0.6);
      g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.9, now + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.9);
      o.connect(g); g.connect(master); o.start(now); o.stop(now + 1);
      const n = ctx.createBufferSource(); n.buffer = noiseBuffer(1.5);
      const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.setValueAtTime(6000, now); f.frequency.exponentialRampToValueAtTime(200, now + 1.3);
      const ng = ctx.createGain(); ng.gain.setValueAtTime(0.5, now); ng.gain.exponentialRampToValueAtTime(0.0001, now + 1.4);
      n.connect(f); f.connect(ng); ng.connect(master); n.start(now);
    },
    click(engine) {
      if (!ctx) return;
      const now = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = engine === "blood" ? 880 : 440;
      g.gain.setValueAtTime(0.15, now); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
      o.connect(g); g.connect(master); o.start(now); o.stop(now + 0.15);
    },
    mute(m) { if (master) master.gain.setTargetAtTime(m ? 0 : 0.9, ctx.currentTime, 0.05); },
    get stream() { return recDest?.stream; },
  };
})();

// Energy for sound: mean speed over a fixed sample of particles.
function inkEnergy() {
  const { n, vx, vy } = state;
  let s = 0; const step = Math.max(1, Math.floor(n / 1024)); let c = 0;
  for (let i = 0; i < n; i += step) { s += Math.hypot(vx[i], vy[i]); c++; }
  return s / c;
}

// ───────────────────────── HUD ─────────────────────────
const hud = hudCanvas.getContext("2d");
let pillRect = null, countRect = null;
const SANS = `-apple-system, "SF Pro Display", "Inter", "Segoe UI", system-ui, sans-serif`;
const MONO = `ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace`;

function roundRect(c, x, y, w, h, r) { c.beginPath(); c.roundRect(x, y, w, h, r); }

function drawHud(c, scale, W_, H_) {
  c.save();
  c.setTransform(scale, 0, 0, scale, 0, 0);
  c.clearRect(0, 0, W_, H_);
  const pad = Math.max(20, Math.min(32, W_ * 0.025));
  const narrow = W_ < 640;

  // top-left: title + count
  c.textBaseline = "alphabetic";
  c.fillStyle = "rgba(243,217,220,0.72)";
  c.font = `600 12px ${SANS}`;
  c.letterSpacing = "3px";
  c.fillText("INK STORM", pad, pad + 10);
  c.letterSpacing = "0px";
  c.fillStyle = "#f7e9ea";
  c.font = `650 ${narrow ? 24 : 32}px ${SANS}`;
  const countText = state.n.toLocaleString("en-US");
  c.fillText(countText, pad, pad + (narrow ? 40 : 48));
  // the count is a button: tap or click to cycle through particle counts
  const countW = c.measureText(countText).width;
  c.font = `500 ${narrow ? 11 : 12}px ${SANS}`; c.fillStyle = "rgba(243,217,220,0.45)";
  c.fillText(narrow ? "tap to change" : "click to change", pad + countW + 10, pad + (narrow ? 40 : 48));
  countRect = { x: pad - 6, y: pad + 12, w: countW + 110, h: narrow ? 36 : 44 };
  c.fillStyle = "rgba(243,217,220,0.6)";
  c.font = `500 ${narrow ? 12 : 14}px ${SANS}`;
  const sub = "particles · simulated in ";
  c.fillText(sub, pad, pad + (narrow ? 60 : 72));
  const subW = c.measureText(sub).width;
  c.fillStyle = BLOOD_RED; c.font = `700 ${narrow ? 12 : 14}px ${SANS}`;
  c.fillText("Blood", pad + subW, pad + (narrow ? 60 : 72));
  const bw = c.measureText("Blood").width;
  c.fillStyle = "rgba(243,217,220,0.6)"; c.font = `500 ${narrow ? 12 : 14}px ${SANS}`;
  c.fillText(" → WebAssembly", pad + subW + bw, pad + (narrow ? 60 : 72));

  // top-right: engine switch + timings
  const cw = narrow ? Math.min(236, W_ - 2 * pad) : 236, cx = narrow ? pad : W_ - pad - cw, cy = narrow ? pad + 76 : pad - 4;
  const ph = 34;
  roundRect(c, cx, cy, cw, ph, 17); c.fillStyle = "rgba(255,255,255,0.07)"; c.fill();
  c.strokeStyle = "rgba(255,255,255,0.12)"; c.lineWidth = 1; c.stroke();
  const half = cw / 2, isBlood = state.engine === "blood";
  roundRect(c, cx + (isBlood ? 3 : half), cy + 3, half - 3, ph - 6, 14);
  c.fillStyle = isBlood ? BLOOD_RED : JS_YELLOW; c.fill();
  c.font = `650 13px ${SANS}`; c.textAlign = "center";
  c.fillStyle = isBlood ? "#fff" : "rgba(243,217,220,0.55)"; c.fillText("Blood", cx + half / 2 + 1, cy + 22);
  c.fillStyle = isBlood ? "rgba(243,217,220,0.55)" : "#1a1405"; c.fillText("JavaScript", cx + half * 1.5 - 1, cy + 22);
  c.textAlign = "left";
  pillRect = { x: cx, y: cy, w: cw, h: ph };

  const ms = median(state.simMs[state.engine]);
  const col = isBlood ? BLOOD_RED : JS_YELLOW;
  c.font = `600 ${narrow ? 22 : 28}px ${MONO}`; c.fillStyle = "#f7e9ea";
  const msText = isNaN(ms) ? "–" : ms.toFixed(1);
  c.fillText(msText, cx, cy + ph + (narrow ? 32 : 38));
  const mw = c.measureText(msText).width;
  c.font = `500 12px ${SANS}`; c.fillStyle = "rgba(243,217,220,0.6)";
  c.fillText("ms / frame of physics", cx + mw + 8, cy + ph + (narrow ? 32 : 38));
  c.font = `500 12px ${MONO}`; c.fillStyle = "rgba(243,217,220,0.6)";
  c.fillText(`${Math.round(state.fps)} fps`, cx, cy + ph + (narrow ? 52 : 60));

  // sparkline of physics time, 60fps budget line
  const sx = cx, sy = cy + ph + (narrow ? 62 : 72), sw = cw, sh = 44, maxMs = 40;
  roundRect(c, sx, sy, sw, sh, 6); c.fillStyle = "rgba(255,255,255,0.035)"; c.fill();
  const budgetY = sy + sh - (16.7 / maxMs) * sh;
  c.strokeStyle = "rgba(243,217,220,0.25)"; c.setLineDash([3, 4]);
  c.beginPath(); c.moveTo(sx, budgetY); c.lineTo(sx + sw, budgetY); c.stroke(); c.setLineDash([]);
  c.font = `500 9px ${SANS}`; c.fillStyle = "rgba(243,217,220,0.4)"; c.fillText("60 fps budget", sx + 4, budgetY - 3);
  const hist = state.history, bwid = sw / 180;
  for (let i = 0; i < hist.length; i++) {
    const h = Math.min(sh, (hist[i].ms / maxMs) * sh);
    c.fillStyle = hist[i].engine === "blood" ? BLOOD_RED : JS_YELLOW;
    c.fillRect(sx + sw - (hist.length - i) * bwid, sy + sh - h, Math.max(1, bwid - 0.3), h);
  }

  // comparison badge once both engines have run at this particle count
  const b = median(state.simMs.blood), j = median(state.simMs.js);
  if (state.simMs.blood.length > 20 && state.simMs.js.length > 20) {
    const txt = `Blood is ${(j / b).toFixed(1)}× faster than JS`;
    c.font = `650 13px ${SANS}`;
    const tw = c.measureText(txt).width + 24;
    roundRect(c, cx + cw - tw, sy + sh + 10, tw, 28, 14);
    c.fillStyle = "rgba(220,31,58,0.18)"; c.fill(); c.strokeStyle = "rgba(220,31,58,0.55)"; c.stroke();
    c.fillStyle = "#ffd9de"; c.fillText(txt, cx + cw - tw + 12, sy + sh + 29);
  }

  // bottom hint
  const showHint = DEMO ? 0 : state.hintAlpha;
  if (showHint > 0.01) {
    c.globalAlpha = showHint;
    c.font = `500 ${narrow ? 12 : 13}px ${SANS}`; c.fillStyle = "rgba(243,217,220,0.7)"; c.textAlign = "center";
    const line = narrow ? "drag to stir · hold, let go · tap Blood/JS to switch" : "drag to stir  ·  hold to gather, let go to burst  ·  space: Blood ⇄ JS  ·  1–4: particle count  ·  M: sound";
    c.fillText(line, W_ / 2, H_ - pad);
    c.textAlign = "left"; c.globalAlpha = 1;
  }

  // engine switch caption
  if (state.toast) {
    const age = (performance.now() - state.toast.t0) / 1000;
    if (age > 2.2) state.toast = null;
    else {
      const a = Math.min(1, age / 0.15) * Math.min(1, (2.2 - age) / 0.4);
      c.globalAlpha = a; c.textAlign = "center";
      c.font = `750 ${narrow ? 34 : 52}px ${SANS}`; c.fillStyle = state.toast.color;
      c.shadowColor = "rgba(0,0,0,0.7)"; c.shadowBlur = 24;
      c.fillText(state.toast.text, W_ / 2, (narrow ? H_ * 0.45 : H_ * 0.2) + 20);
      c.font = `550 ${narrow ? 15 : 20}px ${SANS}`; c.fillStyle = "#f7e9ea";
      // the ratio is live, the same number the badge shows
      const sub = state.toast.sub ?? `${(median(state.simMs.js) / median(state.simMs.blood)).toFixed(1)}× faster than JavaScript`;
      c.fillText(sub, W_ / 2, (narrow ? H_ * 0.45 : H_ * 0.2) + (narrow ? 50 : 56));
      c.shadowBlur = 0; c.textAlign = "left"; c.globalAlpha = 1;
    }
  }

  // demo end card
  if (DEMO && demoSec > END_CARD) {
    const a = Math.min(1, (demoSec - END_CARD) / 0.5);
    c.fillStyle = `rgba(5,2,3,${0.55 * a})`; c.fillRect(0, 0, W_, H_);
    c.globalAlpha = a; c.textAlign = "center";
    c.fillStyle = "#f7e9ea"; c.font = `700 46px ${SANS}`;
    c.fillText(`${(state.n / 1e6).toFixed(0)} million particles.`, W_ / 2, H_ / 2 - 12);
    c.font = `500 22px ${SANS}`; c.fillStyle = "rgba(243,217,220,0.8)";
    const pre = "simulated in ", mid = "Blood", post = " · running in your browser";
    const tw = c.measureText(pre + mid + post).width;
    let x0 = W_ / 2 - tw / 2; c.textAlign = "left";
    c.fillText(pre, x0, H_ / 2 + 30); x0 += c.measureText(pre).width;
    c.fillStyle = BLOOD_RED; c.font = `700 22px ${SANS}`; c.fillText(mid, x0, H_ / 2 + 30); x0 += c.measureText(mid).width;
    c.fillStyle = "rgba(243,217,220,0.8)"; c.font = `500 22px ${SANS}`; c.fillText(post, x0, H_ / 2 + 30);
    c.textAlign = "center"; c.font = `500 15px ${MONO}`; c.fillStyle = "rgba(243,217,220,0.55)";
    c.fillText("blood-lang.org", W_ / 2, H_ / 2 + 66);
    c.textAlign = "left"; c.globalAlpha = 1;
  }

  // demo cursor
  if (DEMO && state.mouse.seen && demoSec < END_CARD) {
    const u = state.mouse.x / state.aspect, v = state.mouse.y;
    const mx = (state.portrait ? 1 - v : u) * W_, my = (state.portrait ? u : v) * H_;
    const r = state.mouse.down ? 9 : 13;
    c.beginPath(); c.arc(mx, my, r, 0, Math.PI * 2);
    c.strokeStyle = "rgba(255,240,240,0.85)"; c.lineWidth = 2; c.stroke();
    c.beginPath(); c.arc(mx, my, 2.5, 0, Math.PI * 2); c.fillStyle = "#fff"; c.fill();
  }
  c.restore();
}

// ───────────────────────── demo autopilot ─────────────────────────
// A scripted ~20 s performance for the screen recording.
let gatherStart = 0, demoSec = 0;
const END_CARD = 19.6, DEMO_END = 22.0;
const demoStats = { blood: { ms: [], frames: 0, time: 0 }, js: { ms: [], frames: 0, time: 0 } };
function demoScript(sec) {
  const A = state.aspect, m = state.mouse;
  let x = -10, y = -10, down = false;
  if (sec < 1.6) { /* the opening burst plays alone */ }
  else if (sec < 6.0) {             // a long sweeping stir
    const u = (sec - 1.6) / 4.4;
    x = A * (0.15 + 0.7 * u); y = 0.5 + 0.24 * Math.sin(u * Math.PI * 3);
  } else if (sec < 8.3) {           // spiral in and gather
    const u = sec - 6.0, r = 0.16 * Math.max(0, 1 - u / 1.7);
    x = A * 0.62 + r * Math.cos(u * 5); y = 0.5 + r * Math.sin(u * 5); down = sec > 6.4 && sec < 7.9;
  } else if (sec < 10.5) {          // figure-eight through the burst
    const u = sec - 8.3;
    x = A * 0.5 + 0.42 * Math.sin(u * 1.5); y = 0.5 + 0.2 * Math.sin(u * 3.0);
  } else if (sec < 16.8) {          // same stir in both engines: JS from 10.5 s, Blood again from 14.5 s
    const u = sec - 10.5;
    x = A * 0.5 + 0.48 * Math.cos(u * 1.25); y = 0.5 + 0.26 * Math.sin(u * 2.0);
  } else if (sec < 19.4) {          // final gather in the centre, then let go
    const u = Math.min(1, (sec - 16.8) / 0.4);
    x = A * 0.5 + (1 - u) * 0.48 * Math.cos(6.3 * 1.25); y = 0.5 + (1 - u) * 0.26 * Math.sin(6.3 * 2.0);
    down = sec > 17.0 && sec < 18.5;
  }
  if (sec > 10.5 && state.engine === "blood" && sec < 14.5) toggleEngine();
  if (sec > 14.5 && state.engine === "js") toggleEngine();
  const now = performance.now();
  if (x > -5) pointerAt(x, y, now); else { m.x = -10; m.y = -10; m.vx = 0; m.vy = 0; m.seen = false; }
  if (down && !m.down) press(); else if (!down && m.down) release();
}

// ───────────────────────── recorder ─────────────────────────
let recorder = null, recCanvas = null, recCtx = null;
function startRecording() {
  recCanvas = document.createElement("canvas");
  recCanvas.width = glCanvas.width; recCanvas.height = glCanvas.height;
  recCtx = recCanvas.getContext("2d");
  const stream = recCanvas.captureStream(60);
  const aud = audio.stream; if (aud) for (const t of aud.getAudioTracks()) stream.addTrack(t);
  // Prefer H.264 (hardware-encoded on most machines) so recording doesn't steal CPU from the simulation.
  const mime = ["video/mp4;codecs=avc1.640033,mp4a.40.2", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=h264,opus", "video/webm;codecs=vp9,opus", "video/webm"].find((m) => MediaRecorder.isTypeSupported(m));
  const ext = mime.startsWith("video/mp4") ? "mp4" : "webm";
  recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 30_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    const blob = new Blob(chunks, { type: mime });
    const r = await fetch(`/upload/inkstorm-raw.${ext}`, { method: "POST", body: blob });
    document.title = r.ok ? "RECORDED" : "UPLOAD FAILED";
  };
  recorder.start(250);
}

// ───────────────────────── main loop ─────────────────────────
resize();
const startN = params.has("n") ? COUNTS[Math.max(0, Math.min(3, (+params.get("n") || 2) - 1))] : (MOBILE ? 500_000 : 4_000_000);
setCount(startN, 6e8);   // first load: a longer warm-up is fine
if (params.get("engine") === "js") state.engine = "js";

let demoT0 = 0, demoDone = false, demoReady = !DEMO, fastFrames = 0;
// The demo starts only once the page is visible and drawing at full rate (a hidden or
// throttled window would make a bad take), then records itself.
function maybeStartDemo(dtReal) {
  fastFrames = document.visibilityState === "visible" && dtReal < 0.03 ? fastFrames + 1 : 0;
  if (fastFrames < 45) return;
  demoReady = true;
  audio.start();
  demoT0 = performance.now();
  if (RECORD) startRecording();
}

function frame(now) {
  const dtReal = Math.min(0.1, (now - state.lastFrame) / 1000);
  state.lastFrame = now;
  state.fps = state.fps * 0.93 + (1 / Math.max(dtReal, 1e-3)) * 0.07;

  if (DEMO && !demoReady) { maybeStartDemo(dtReal); requestAnimationFrame(frame); return; }
  if (DEMO) {
    const sec = (demoSec = (now - demoT0) / 1000);
    demoScript(sec);
    if (sec > 2 && sec < END_CARD) { const d = demoStats[state.engine]; d.frames++; d.time += dtReal; }
    if (sec > DEMO_END && !demoDone) {
      demoDone = true;
      if (RECORD && recorder) recorder.stop();
      const rep = { n: state.n, ua: navigator.userAgent.match(/Chrome\/\d+/)?.[0] };
      for (const k of ["blood", "js"]) rep[k] = { ms: +median(demoStats[k].ms).toFixed(2), fps: +(demoStats[k].frames / demoStats[k].time).toFixed(1) };
      fetch("/report", { method: "POST", body: JSON.stringify(rep) }).catch(() => {});
    }
  }
  // mouse velocity decays when the pointer rests
  const m = state.mouse;
  if (now - m.lastMove > 50) { const d = Math.pow(0.85, Math.min(1, dtReal * 60)); m.vx *= d; m.vy *= d; }
  const step = DEMO ? 1 / 60 : Math.min(1 / 60, Math.max(1 / 240, dtReal));
  const k = step * 60;
  if (m.down) state.blast = Math.max(-14, state.blast - 40 * step); else state.blast *= Math.pow(0.9, k);
  if (m.down && !gatherStart) gatherStart = now; if (!m.down) gatherStart = 0;

  // fixed physics step per frame: when an engine can't keep up, the storm visibly slows
  stepSim(step);
  state.t += step;
  state.frame++;
  governor.tick(dtReal);
  render();

  if (state.interacted) state.hintAlpha = Math.max(0, state.hintAlpha - 0.004);
  drawHud(hud, hudScale, cssW, cssH);
  if (recCtx) { recCtx.drawImage(glCanvas, 0, 0); recCtx.drawImage(hudCanvas, 0, 0); }
  if (state.frame % 3 === 0) audio.update(inkEnergy() + Math.hypot(m.vx, m.vy) * 0.3, m.down, gatherStart ? (now - gatherStart) / 1000 : 0);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// for automation / debugging
window.ink = { state, setCount, toggleEngine, bloom };

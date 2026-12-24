// Node benchmark: Blood wasm vs JS twin on identical buffers. Also checks they agree.
import fs from "node:fs";
import { jsStep } from "../docs/sim_js.js";
const N = +(process.argv[2] || 1_000_000), FRAMES = 120;
const mod = new WebAssembly.Module(fs.readFileSync(new URL("../docs/inkstorm.wasm", import.meta.url)));
console.log("imports:", WebAssembly.Module.imports(mod).length, "exports:", WebAssembly.Module.exports(mod).map(e => e.name).join(","));
const e = new WebAssembly.Instance(mod, {}).exports;
e.__wasm_call_ctors?.();
const base = e.blood_alloc(16 * N, 16) >>> 0;
const views = () => [0, 1, 2, 3].map(k => new Float32Array(e.memory.buffer, base + 4 * N * k, N));
let [px, py, vx, vy] = views();
let s = 12345;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < N; i++) { px[i] = rnd() * 1.78; py[i] = rnd(); vx[i] = 0; vy[i] = 0; }
const snapshot = views().map(v => v.slice());
const args = f => [f * 0.016, 0.016, 1.78, 0.6 + 0.3 * Math.sin(f * 0.05), 0.5, 0.3, -0.2, f % 60 < 10 ? 3 : 0];
function run(name, stepper) {
  views().forEach((v, k) => v.set(snapshot[k]));
  const times = [];
  for (let f = 0; f < FRAMES; f++) { const t0 = performance.now(); stepper(f); times.push(performance.now() - t0); }
  const warm = times.slice(20).sort((a, b) => a - b);
  console.log(`${name.padEnd(6)} median ${warm[warm.length >> 1].toFixed(2)} ms  p10 ${warm[(warm.length * 0.1) | 0].toFixed(2)} ms`);
  return views().map(v => v.slice());
}
const b = run("blood", f => e.ink_step(base, N, base + 4 * N, N, base + 8 * N, N, base + 12 * N, N, ...args(f)));
const j = run("js", f => { const [a, b2, c, d] = views(); jsStep(a, b2, c, d, ...args(f)); });
let maxd = 0; for (let k = 0; k < 4; k++) for (let i = 0; i < N; i += 97) maxd = Math.max(maxd, Math.abs(b[k][i] - j[k][i]));
console.log("max |blood - js| after", FRAMES, "frames (sampled):", maxd.toExponential(2));

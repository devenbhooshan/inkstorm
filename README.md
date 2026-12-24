# Ink Storm

**[▶ Play it](https://devenbhooshan.in/inkstorm/)**

Stir millions of particles of ink with your cursor. The physics is written in
[Blood](https://blood-lang.org), compiled to a 5.6 KB WebAssembly module with zero imports.
JavaScript only uploads the particle buffer to WebGL2 and plays the sound.

Press **Space** to run the *same* simulation as plain JavaScript on the same memory, and
watch the frame rate drop.

| Physics per frame (Chrome 159, Apple Silicon) | 2M particles | 4M particles |
|---|---|---|
| Blood → wasm | 5.1 ms | 10.1 ms |
| JavaScript   | 20.3 ms | 40.4 ms |

Both engines run the identical algorithm (the same cheap sine approximation, no `Math.sin`)
on the same `Float32Array`s. `bench/bench.mjs` reproduces the numbers in Node and checks that
both produce the same particles.

## Controls

drag: stir · hold: gather · release: burst · Space or tap the switch: Blood ⇄ JS · click the count (or 1–4): change particle count · M: sound · R: burst at cursor

Desktop starts at 4M particles and phones at 500k; if Blood can't hold ~50 fps, it steps down automatically.

## Layout

- [`sim/sim.blood`](sim/sim.blood): the whole simulation (`ink_step`), plus tests
- [`docs/`](docs/): the static site: `main.js` (WebGL2, WebAudio, HUD), [`sim_js.js`](docs/sim_js.js) (the JS twin), `inkstorm.wasm`
- `build.sh`: `blood build inkstorm.root --cdylib --target wasm32-unknown-unknown --opt 3`
- `serve.py`: local server; `?demo&record` plays a scripted 22 s take and saves the video

## Build and run locally

```sh
./build.sh                  # needs blood plus a wasm32-capable clang and wasm-ld (wasi-sdk works)
python3 serve.py 8787       # then open http://127.0.0.1:8787
node bench/bench.mjs 2000000
```

Built with Blood v0.0.21 (pre-alpha). `inkstorm.wasm` includes parts of Blood's standard
library, © 2026 Anomaly, [MIT License](https://github.com/anomalyco/blood/blob/main/LICENSE).

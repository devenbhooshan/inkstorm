// The JavaScript twin of sim/sim.blood: same algorithm, same constants, same memory.
// Used for the live "Blood vs JS" switch.
function psin(u) {
  const a = u - Math.floor(u + 0.5);
  return a * (8 - 16 * Math.abs(a));
}

export function jsStep(px, py, vx, vy, t, dt, aspect, mx, my, mvx, mvy, blast) {
  const n = px.length;
  const drag = 2.4, a1 = 0.34, a2 = 0.13;
  const p1x = t * 0.031, p1y = t * -0.023, p2x = t * -0.047, p2y = t * 0.039;
  for (let i = 0; i < n; i++) {
    const x = px[i], y = py[i];
    const bx = 0.32 * psin(y * 0.61 + x * 0.23 + t * 0.017);
    const by = 0.32 * psin(x * 0.53 - y * 0.31 - t * 0.013);
    const u1 = (x + bx) * 1.15 + p1x, w1 = (y + by) * 1.15 + p1y;
    const sx1 = psin(u1), cx1 = psin(u1 + 0.25), sy1 = psin(w1), cy1 = psin(w1 + 0.25);
    const u2 = (x + y * 0.37) * 2.9 + p2x, w2 = (y - x * 0.29) * 2.9 + p2y;
    const sx2 = psin(u2), cx2 = psin(u2 + 0.25), sy2 = psin(w2), cy2 = psin(w2 + 0.25);
    const ux = a1 * sx1 * cy1 + a2 * sx2 * cy2;
    const uy = 0 - a1 * cx1 * sy1 - a2 * cx2 * sy2;
    const dx = x - mx, dy = y - my;
    const w = 1 / (1 + (dx * dx + dy * dy) * 70);
    const ax = (ux - vx[i]) * drag + (mvx * 4 - dy * 6 + dx * blast) * w;
    const ay = (uy - vy[i]) * drag + (mvy * 4 + dx * 6 + dy * blast) * w;
    const nvx = vx[i] + ax * dt, nvy = vy[i] + ay * dt;
    const nx = x + nvx * dt, ny = y + nvy * dt;
    px[i] = nx - Math.floor(nx / aspect) * aspect;
    py[i] = ny - Math.floor(ny);
    vx[i] = nvx;
    vy[i] = nvy;
  }
  return n;
}

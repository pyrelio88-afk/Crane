// Sample a damped spring (mass 1) into a CSS linear() easing. Own implementation; parameters tuned for Crane.
// usage: node spring-linear.mjs <stiffness> <damping> [points]
export function spring(stiffness, damping, points = 24) {
  const w0 = Math.sqrt(stiffness), zeta = damping / (2 * Math.sqrt(stiffness));
  const x = (t) => {
    if (zeta < 1) { const wd = w0 * Math.sqrt(1 - zeta * zeta); return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t)); }
    return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  };
  // settle time: first t after which |1-x| < 0.001 stays
  let T = 0; for (let t = 0; t < 10; t += 0.001) { if (Math.abs(1 - x(t)) > 0.001) T = t; }
  const out = [];
  for (let i = 0; i <= points; i++) { const t = (i / points) * T; out.push(+x(t).toFixed(3)); }
  out[out.length - 1] = 1;
  return { easing: `linear(${out.join(", ")})`, durationMs: Math.round(T * 1000) };
}
if (process.argv[2]) console.log(JSON.stringify(spring(+process.argv[2], +process.argv[3], +(process.argv[4] ?? 24))));

// Chance that can be repeated: the same number gives the same work again.
export function dice(seed) {
  let s = 0; for (const c of String(seed)) s = (Math.imul(s, 31) + c.charCodeAt(0)) | 0;
  const f = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  f.any = (l) => l[Math.floor(f() * l.length)]; f.int = (a, b) => a + Math.floor(f() * (b - a + 1)); f.in = (a, b) => a + f() * (b - a); f.yes = (p) => f() < p; f.bell = () => (f() + f() + f() + f() - 2) / 0.58;
  return f;
}

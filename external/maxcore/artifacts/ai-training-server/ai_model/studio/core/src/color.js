// Colors as the eye sees them: lightness, strength and hue (OKLCH). The model names a color with three tokens.
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), gam = (c) => { c = c < 0 ? 0 : c > 1 ? 1 : c; return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055; };
export function toLch(hex) {
  const [r, g, b] = [0, 2, 4].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255)), l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s; return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}
export function toRgb([L, C, h]) {
  for (let k = 0; k < 24; k++) { const a = C * Math.cos((h * Math.PI) / 180), b = C * Math.sin((h * Math.PI) / 180), l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const c = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]; if (k === 23 || c.every((x) => x > -0.002 && x < 1.002)) return c.map(gam); C *= 0.93; }
}
export const HUES = 30, LIGHTS = 20, STRONG = 10;
export const colorTokens = ([L, C, h]) => [`v${Math.min(LIGHTS - 1, Math.floor(L * LIGHTS))}`, `w${Math.min(STRONG - 1, Math.floor((C / 0.3) * STRONG))}`, `u${Math.floor(h / (360 / HUES)) % HUES}`];
export const tokensColor = (v, w, u) => toRgb([(+v.slice(1) + 0.5) / LIGHTS, ((+w.slice(1) + 0.35) / STRONG) * 0.3, (+u.slice(1) + 0.5) * (360 / HUES)]);

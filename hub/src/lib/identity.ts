/**
 * Every person and agent keeps one hue, picked from their name, so they look the same on every screen.
 * The hue is drawn by the .id-tint and .id-dot classes (src/index.css) at the theme's lightness and chroma,
 * muted on purpose: orange belongs to what waits on you, so it is not among them.
 */
const HUES = [292, 252, 208, 165, 130, 100, 345, 320];

export function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return HUES[Math.abs(h) % HUES.length];
}

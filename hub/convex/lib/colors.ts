// Project and workspace colours: all pass 4.5:1 against white text.
export const COLORS = ['#4f46e5', '#0e7490', '#15803d', '#b45309', '#be123c', '#7e22ce', '#1d4ed8', '#9f1239'];

export function pickColor(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return COLORS[Math.abs(h) % COLORS.length];
}

/** "Vale by ResumeGuru" -> "VAL". */
export function projectKey(name: string) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return 'PRJ';
  if (words.length === 1) return words[0].slice(0, 3).padEnd(2, 'X');
  return words.slice(0, 3).map((w) => w[0]).join('');
}

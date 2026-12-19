/** "Vale by ResumeGuru" -> "VAL". */
export function projectKey(name: string) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return 'PRJ';
  if (words.length === 1) return words[0].slice(0, 3).padEnd(2, 'X');
  return words.slice(0, 3).map((w) => w[0]).join('');
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Read every block. Static type and shape steps and inline colour aliases
// are separate so Tailwind keeps the live references in its utilities.
const css = readFileSync(join(__dirname, '../src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
export const declarations = Array.from(
  css.matchAll(/@theme\s+(?:inline|static)\s*\{([^}]+)\}/g),
  (match) => match[1],
).join('\n');
export const theme = Object.fromEntries(
  [...declarations.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value]),
);

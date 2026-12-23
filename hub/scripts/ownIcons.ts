/* `import { Plus } from 'lucide-react'` goes through one file that names every icon there is. The start's rule (startChunks.ts) follows
   imports, so through that file it found each icon any page uses, and everyone downloaded them all before the first page. A build
   sends each import to the icon's own file instead. */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';

const FROM = 'lucide-react';

/** Each name the package gives, and the file that has it. */
export function iconFiles(barrel: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const [, names, file] of barrel.matchAll(/export \{([^}]*)\} from ['"](\.\/[^'"]+)['"]/g))
    for (const name of names.split(',')) {
      const [, own, as = own] = /^\s*(\w+)(?: as (\w+))?\s*$/.exec(name) ?? [];
      if (own === 'default') files.set(as, file);
    }
  return files;
}

/** The code with each icon asked for by its own file. A name that is no icon stays with the package. */
export function ownIcons(code: string, files: Map<string, string>, folder: string): string {
  return code.replace(/import\s*\{([^}]*)\}\s*from\s*["']lucide-react["'];?/g, (_, names: string) => {
    const rest: string[] = [];
    const own = names.split(',').flatMap((name) => {
      const [, icon, as = icon] = /^\s*(\w+)(?: as ([\w$]+))?\s*$/.exec(name) ?? [];
      if (!icon) return [];
      const file = files.get(icon);
      if (file) return [`import ${as} from ${JSON.stringify(path.posix.join(folder, file))};`];
      rest.push(name.trim());
      return [];
    });
    if (rest.length) own.push(`import { ${rest.join(', ')} } from '${FROM}';`);
    return own.join(' ');
  });
}

export function iconImports(): Plugin {
  // The browser's copy sits beside the one Node is given.
  const folder = path
    .join(path.dirname(createRequire(import.meta.url).resolve(`${FROM}/package.json`)), 'dist/esm')
    .replaceAll('\\', '/');
  let files: Map<string, string>;
  return {
    name: 'krnl-icon-imports',
    apply: 'build',
    // After the types are gone, so what is left is what runs.
    enforce: 'post',
    buildStart() {
      files = iconFiles(fs.readFileSync(`${folder}/${FROM}.mjs`, 'utf8'));
      if (files.size < 1000) this.error(`${FROM} no longer lists its icons as scripts/ownIcons.ts reads them`);
    },
    transform: {
      filter: { id: { exclude: /node_modules/ }, code: FROM },
      handler: (code) => ownIcons(code, files, folder),
    },
  };
}

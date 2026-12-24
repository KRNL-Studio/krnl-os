// Writes each text file a browser loads a second time, compressed: `app.js` and `app.js.br`. The core sends the small one to a
// browser that takes Brotli (static_ui in krnl-api), so a customer's machine never compresses anything itself.
//
//   node scripts/compress.mjs dist-desktop
//
// The server's image runs it, once the UI is built and the kit signed (krnl/Dockerfile.serve). The desktop app reads its files from the
// same computer, so it does without. The device kit (agent/) is left alone: devices check it against its signature.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const compress = promisify(brotliCompress);
const TEXT = /\.(?:js|css|html|svg|json)$/;

/** The files it wrote, and what they come to before and after. */
export async function compressBuild(folder) {
  const names = (await fs.readdir(folder, { recursive: true })).filter(
    (name) => TEXT.test(name) && !/^(?:agent|\.vite)[\\/]/.test(name),
  );
  const done = await Promise.all(
    names.map(async (name) => {
      const file = path.join(folder, name);
      const plain = await fs.readFile(file);
      const small = await compress(plain, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } });
      if (small.length >= plain.length) return [];
      await fs.writeFile(`${file}.br`, small);
      return [{ name, before: plain.length, after: small.length }];
    }),
  );
  return done.flat();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folder = process.argv[2];
  if (!folder) throw new Error('Name the built folder: node scripts/compress.mjs dist-desktop');
  const files = await compressBuild(folder);
  if (!files.some(({ name }) => name === 'index.html'))
    throw new Error(`${folder} has no index.html: build the UI first`);
  const sum = (key) => Math.round(files.reduce((all, file) => all + file[key], 0) / 1000);
  console.log(`${files.length} files compressed, ${sum('before')} kB to ${sum('after')} kB`);
}

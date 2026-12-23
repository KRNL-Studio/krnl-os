#!/usr/bin/env node
// Asks for every file of the app through the front door once, so that the Cloudflare machines nearest to
// here keep them. After a release none of them has: each page's first opening fetches its files from Singapore.
//
//   node krnl/tools/cloud-door/warm.mjs https://<workspace>.krnlcloud.app
import { pathToFileURL } from 'node:url';

const AT_ONCE = 12;
const named = (text) => [...text.matchAll(/(?:assets\/|\.\/|url\(["']?)([\w.~-]+\.(?:js|css|woff2))/g)].map(([, name]) => name);

/** Follows the page's files to the files that they name. Says how many there were, and how they were answered. */
export async function warm(origin) {
  const page = await fetch(`${origin}/w/warm`);
  const seen = new Set(page.ok ? named(await page.text()) : []);
  if (!seen.size) throw new Error(`${origin} is not a workspace: it answered ${page.status} and named no files`);
  const answers = {};
  const ask = async (name) => {
    const answer = await fetch(`${origin}/assets/${name}`);
    const text = await answer.text();
    const said = `${answer.status} ${answer.headers.get('cf-cache-status') ?? 'not kept'}`;
    answers[said] = (answers[said] ?? 0) + 1;
    return answer.ok && !name.endsWith('.woff2') ? named(text) : [];
  };
  for (const waiting = [...seen]; waiting.length; ) {
    for (const name of (await Promise.all(waiting.splice(0, AT_ONCE).map(ask))).flat()) {
      if (!seen.has(name)) waiting.push(name);
      seen.add(name);
    }
  }
  return { files: seen.size, answers };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { files, answers } = await warm(new URL(process.argv[2]).origin);
  console.log(`${files} files`, answers);
}

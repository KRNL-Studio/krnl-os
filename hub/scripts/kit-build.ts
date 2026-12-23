// What a build ships of the signed agent kit manifest (public/agent/kit.json and kit.sig).
//
// Those two files are made by the image build (scripts/kit-sign.mjs) and are not committed, so a copy
// left in public/agent by an earlier deploy goes stale as soon as a kit file changes. Vite copies
// public/ as it is, so a later build would ship a manifest whose hashes no longer match the files beside
// it, and every device would refuse that kit. So a build keeps kit.json only while it matches the files built
// beside it, and drops it with a warning otherwise.
//
// The desktop build is the same. A core on this computer signs its own kit (krnl-api agent_kit.rs) and
// its setup command points the device there, so it needs no kit.json. A hosted krnl-serve (krnl/Dockerfile.serve,
// KRNL Cloud) is built with build:desktop too, and its devices check KRNL OS's own signature: it offers a
// device kit only when the image signs it after the build (scripts/kit-sign.mjs, run by krnl/Dockerfile.serve
// with KRNL_SIGN_KIT=1). Only os.krnl.studio's image is signed (docs/agent-api.md).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/** Why the kit.json in `dir` does not describe the kit files there, or null when it does (or there is none). */
export function staleKitManifest(dir: string): string | null {
  let manifest: { files?: Record<string, unknown> };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'kit.json'), 'utf8'));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'kit.json is not readable JSON';
  }
  const listed = JSON.parse(fs.readFileSync(path.join(dir, 'kit-files.json'), 'utf8')) as string[];
  const files = manifest.files ?? {};
  const unsigned = listed.filter((name) => !(name in files));
  if (unsigned.length) return `kit.json does not cover ${unsigned.join(', ')}`;
  const off = Object.entries(files).filter(([name, hash]) => {
    try {
      return sha256(fs.readFileSync(path.join(dir, name))) !== hash;
    } catch {
      return true;
    }
  });
  return off.length ? `kit.json no longer matches ${off.map(([n]) => n).join(', ')}` : null;
}

/** Drop a signed manifest the build must not ship: one that no longer matches its kit. */
export function agentKitManifest(): Plugin {
  let outDir = '';
  return {
    name: 'krnl-agent-kit-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const dir = path.join(outDir, 'agent');
      const stale = staleKitManifest(dir);
      if (!stale) return;
      for (const name of ['kit.json', 'kit.sig']) fs.rmSync(path.join(dir, name), { force: true });
      this.warn(`left out the agent kit's kit.json and kit.sig: ${stale}. The image build signs the kit again.`);
    },
  };
}

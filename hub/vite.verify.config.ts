import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import base from './vite.config';

// Also use local sign-in for the built screen tests. The proxy only runs when serving.
export default defineConfig((env) => {
  const config = base({ ...env, command: 'serve', isPreview: false });
  const allow = [import.meta.dirname, fs.realpathSync(path.join(import.meta.dirname, 'node_modules'))];
  return { ...config, server: { fs: { allow } } };
});

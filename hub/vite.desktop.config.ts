import { defineConfig } from 'vite';
import base from './vite.config';

// The same bundle serves the desktop and a hosted core.
export default defineConfig((env) => ({
  ...base({ ...env, command: 'build' }),
  build: { outDir: 'dist-desktop', emptyOutDir: true },
}));

import { defineConfig } from 'vite';
import base from './vite.config';

// The same bundle serves the desktop and a hosted core. Only where it lands differs from `npm run build`.
export default defineConfig((env) => {
  const config = base({ ...env, command: 'build' });
  return { ...config, build: { ...config.build, outDir: 'dist-desktop', emptyOutDir: true } };
});

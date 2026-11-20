// dist/devmode-loader.js: the loader as one classic script, for apps with no bundler. Built by `npm run build`.
import { build } from 'esbuild';
import { loaderOptions } from './loader-options.mjs';

await build({ ...loaderOptions, outfile: 'dist/devmode-loader.js' });

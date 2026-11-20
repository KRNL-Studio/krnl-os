// How the loader becomes one classic script. Not minified, so a person copying it into their public
// folder can read what they are running. Shared by the build and by the tests that check the result.
export const loaderOptions = {
  entryPoints: ['src/script.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  legalComments: 'none',
  charset: 'utf8',
  banner: { js: '/* @krnl/devmode dev mode loader: src/loader.ts and src/pinned.ts, bundled. */' },
};

/* home.html, finished. Someone with no account sees a whole first screen from the HTML alone: the words, the buttons, the styles
   and the type are all in it, and the page's script only brings it to life. This runs at the end of a build:

   - renders the page and puts it in the HTML
   - puts the page's stylesheet in the HTML, with its two small fonts inside, so nothing swaps and nothing moves
   - asks for the print's distance field early, since the script needs it straight away
   - fails the build when a visitor would download more than the budget. */
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { runnerImport, type Plugin, type Rolldown } from 'vite';
import react from '@vitejs/plugin-react';

/** What a visitor downloads before anything is touched, in bytes. HTML and scripts are counted as they travel, compressed. */
export const BUDGET = { html: 50_000, script: 100_000, field: 30_000 };

const PAGE = 'home.html';

type Bundle = Rolldown.OutputBundle;

/** Every script a page, or a part of the app, starts with: its own and all it imports, but not what it may load later. */
export function startingScripts(bundle: Bundle, page: string): Rolldown.OutputChunk[] {
  const entry = Object.values(bundle).find(
    (f) => f.type === 'chunk' && (f.isEntry || f.isDynamicEntry) && f.facadeModuleId?.endsWith(page),
  );
  const all = new Set<string>();
  const add = (name: string) => {
    const file = bundle[name];
    if (file?.type !== 'chunk' || all.has(name)) return;
    all.add(name);
    file.imports.forEach(add);
  };
  if (entry) add(entry.fileName);
  return [...all].map((name) => bundle[name] as Rolldown.OutputChunk);
}

export const text = (file: { source: string | Uint8Array }) =>
  typeof file.source === 'string' ? file.source : Buffer.from(file.source).toString();

/** A replacement that has to happen: a page that quietly misses its styles or its words is worse than a failed build. */
export function swap(html: string, find: string | RegExp, put: (match: string, ...groups: string[]) => string): string {
  let found = false;
  const next = html.replace(find, (match, ...groups) => {
    found = true;
    return put(match, ...groups);
  });
  if (!found) throw new Error(`The page is not as it was: nothing matched ${find}`);
  return next;
}

/** The words need no stylesheet, and the runner has no CSS pipeline. */
const noStyles: Plugin = {
  name: 'krnl-no-styles',
  enforce: 'pre',
  resolveId: (id) => (id.endsWith('.css') ? '\0no-styles' : undefined),
  load: (id) => (id === '\0no-styles' ? '' : undefined),
};

/** `atRoot`: `vite preview` answers the root with the home page, as the core does (static_ui in krnl-api). */
export function homePage({ atRoot = false } = {}): Plugin {
  let root = process.cwd();
  return {
    name: 'krnl-home-page',
    apply: (_, { command }) => command === 'build' || atRoot,
    enforce: 'post',
    config: ({ build }) => ({
      build: { rolldownOptions: { input: build?.rolldownOptions?.input ? undefined : ['index.html', PAGE] } },
    }),
    configResolved(config) {
      root = config.root;
    },
    configurePreviewServer(server) {
      if (!atRoot) return;
      server.middlewares.use((req, _res, next) => {
        // Someone who signed in here gets the app.
        const [at, query] = (req.url ?? '').split('?');
        if (at === '/' && !/(^|;\s*)krnl_signed_in=1/.test(req.headers.cookie ?? ''))
          req.url = `/${PAGE}${query === undefined ? '' : `?${query}`}`;
        next();
      });
    },
    async generateBundle(_, bundle) {
      const page = bundle[PAGE];
      if (page?.type !== 'asset') return;
      const asset = (url: string) => {
        const file = bundle[url.replace(/^\//, '')];
        if (file?.type !== 'asset') throw new Error(`${PAGE} asks for ${url}, which is not in the build`);
        return file;
      };
      const { module } = await runnerImport<{ render(): string }>(path.join(root, 'src/pages/landing/render.tsx'), {
        root,
        configFile: false,
        envDir: false,
        mode: 'production',
        logLevel: 'error',
        plugins: [react(), noStyles],
        resolve: { alias: { '@': path.join(root, 'src') } },
      });
      let html = swap(text(page), '<div id="root"></div>', () => `<div id="root">${module.render()}</div>`);
      html = swap(html, /<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/, (_link, href) => {
        const css = text(asset(href))
          .replace(
            /url\((\/assets\/[^)]+\.woff2)\)/g,
            (_url, font: string) => `url(data:font/woff2;base64,${Buffer.from(asset(font).source).toString('base64')})`,
          )
          // The type is already here, so the first frame waits the moment it takes to read rather than show another face.
          .replaceAll('font-display:swap', 'font-display:block');
        return `<style>${css}</style>`;
      });
      const field = Object.values(bundle).find((f) => f.type === 'asset' && /\/field-[^/]+\.bin$/.test(f.fileName));
      if (field?.type !== 'asset') throw new Error(`${PAGE}: the print's field is not in the build`);
      html = swap(
        html,
        '</head>',
        () =>
          `  <link rel="preload" as="fetch" media="(prefers-reduced-motion: no-preference)" href="/${field.fileName}">\n  </head>`,
      );
      page.source = html;

      const scripts = startingScripts(bundle, PAGE);
      const app = scripts
        .flatMap((chunk) => chunk.moduleIds)
        .filter((id) => /\/src\/(?:boot|app\/|backend\/|index\.css)|node_modules\/(?:convex|@base-ui)/.test(id));
      if (app.length) this.error(`${PAGE} pulls in the app: ${app.slice(0, 5).join(', ')}`);
      const sizes = {
        html: gzipSync(html).length,
        script: scripts.reduce((sum, chunk) => sum + gzipSync(chunk.code).length, 0),
        field: Buffer.from(field.source).length,
      };
      for (const [name, most] of Object.entries(BUDGET)) {
        const size = sizes[name as keyof typeof BUDGET];
        if (size > most)
          this.error(
            `${PAGE}: ${name} is ${size} bytes and the budget is ${most} (scripts/homePage.ts)\n` +
              (name === 'script'
                ? scripts
                    .map(
                      (c) =>
                        `${gzipSync(c.code).length} ${c.fileName}: ${Object.entries(c.modules)
                          .sort((a, b) => b[1].renderedLength - a[1].renderedLength)
                          .slice(0, 12)
                          .map(([id, m]) => `${id.split('/').slice(-2).join('/')} ${m.renderedLength}`)
                          .join(', ')}`,
                    )
                    .join('\n')
                : ''),
          );
      }
      this.info(
        `${PAGE}: ${Object.entries(sizes)
          .map(([name, size]) => `${name} ${(size / 1000).toFixed(1)} kB`)
          .join(', ')} (${scripts.map((c) => c.fileName.split('/').pop()).join(', ')})`,
      );
    },
  };
}

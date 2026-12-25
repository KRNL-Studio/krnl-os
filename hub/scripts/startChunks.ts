/* The first page used to arrive as about 140 small files. Each compresses on its own and asks for its own request, which
   cost about 40 KB and a long queue on a slow machine. The modules every start needs go into a few files instead.

   A module joins a file only when everyone who loads that file needs it, so nobody downloads more than before:

   - common: what the home page and the app both start with
   - boot:   what the app starts with, signed in or not
   - shell:  what comes with the sidebar

   Libraries sit in files of their own. They change less often than our code, so a browser keeps them between releases.
   A file only ever imports from the ones above it, so no two wait for each other. */
import type { Rolldown } from 'vite';

type Graph = { getModuleInfo: (id: string) => { importedIds: readonly string[] } | null };

const ROOTS = { home: '/src/home.tsx', main: '/src/main.tsx', boot: '/src/boot.tsx', shell: '/src/shell/Shell.tsx' };

/** A module and everything it imports straight away. What it may load later is left out. */
function reach(graph: Graph, root: string): Set<string> {
  // A start that moved would quietly put the app back into 140 files.
  if (!graph.getModuleInfo(root)) throw new Error(`startChunks: ${root} is not in the build`);
  const all = new Set<string>();
  const next = [root];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (all.has(id)) continue;
    all.add(id);
    next.push(...(graph.getModuleInfo(id)?.importedIds ?? []));
  }
  return all;
}

/** Which file a module belongs in, or null to leave it where the bundler puts it. */
export function startChunk(folder: string) {
  // Windows gives the folder with backslashes. Module names always have slashes.
  const root = folder.replaceAll('\\', '/');
  let starts: Record<keyof typeof ROOTS, Set<string>> | undefined;
  // The four themselves stay out, so each is still a file of its own that can be asked for by name.
  const roots = new Set(Object.values(ROOTS).map((file) => root + file));
  return (id: string, graph: Graph): string | null => {
    starts ??= {
      home: reach(graph, root + ROOTS.home),
      main: reach(graph, root + ROOTS.main),
      boot: reach(graph, root + ROOTS.boot),
      shell: reach(graph, root + ROOTS.shell),
    };
    const { home, main, boot, shell } = starts;
    const app = main.has(id) || boot.has(id) || shell.has(id);
    if (roots.has(id) || !app || (main.has(id) && !home.has(id))) return null;
    const file = home.has(id) ? 'common' : boot.has(id) ? 'boot' : 'shell';
    return id.includes('/node_modules/') ? `${file}-libraries` : file;
  };
}

/** A small module of ours that needs nothing the start did not bring can share a file with others like it, and brings no other file
    along. What the home page shows stays out: it starts without the app. */
export function lightChunk(folder: string) {
  const root = folder.replaceAll('\\', '/');
  const start = startChunk(folder);
  let home: Set<string> | undefined;
  return (id: string, graph: Graph): string | null => {
    home ??= reach(graph, root + ROOTS.home);
    if (!id.startsWith(`${root}/s`) || !/\.tsx?$/.test(id) || home.has(id)) return null;
    return graph.getModuleInfo(id)?.importedIds.every((other) => start(other, graph)) ? 'light' : null;
  };
}

export const startChunks = (folder: string): Rolldown.OutputOptions['codeSplitting'] => ({
  // The rule above already takes a module's imports with it.
  includeDependenciesRecursively: false,
  groups: [
    { debugName: 'start', name: startChunk(folder) },
    // What it takes to attach a file. One uses the next, and five small files compress worse than one.
    { debugName: 'attaching', name: 'attaching', test: /\/src\/(?:attachments\/(?:useUploads|files)|knowledge\/attachments|lib\/pictures|theme\/made\/photo)\.ts$/ },
    // An icon that three pages or more show, or it would be a file of its own for each set of pages. The others go with their page.
    { debugName: 'icons', name: 'icons', test: /\/lucide-react\//, minShareCount: 3 },
    // Our own small modules that most pages use. A page asked for a dozen files of a few lines each.
    { debugName: 'light', name: lightChunk(folder), minShareCount: 8, maxModuleSize: 3000 },
  ],
});

/* `cn` lets the last of two classes that set the same thing win, and asks tailwind-merge which those are. To answer, that library draws a
   map of every class Tailwind could ever have. Once it has run it takes about 3 MB on every page, and the editor brings a second copy of
   it. A build knows which classes there are: Tailwind has a rule for no others. So the library is asked about each of them here, and the
   app gets the answers. The tests and the dev server keep the library itself. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Scanner } from '@tailwindcss/oxide';
import type { Plugin } from 'vite';

/** What the two versions in the build have in common. */
type Config = {
  conflictingClassGroups: Record<string, readonly string[]>;
  conflictingClassGroupModifiers: Record<string, readonly string[]>;
};
type Parsed = { modifiers: string[]; baseClassName: string };
type Library = {
  twMerge: (classes: string) => string;
  getDefaultConfig: () => Config;
  createTailwindMerge: (config: () => object) => (classes: string) => string;
};

/** Every class the app and its libraries may use, as Tailwind finds them. */
export function classesIn(folder: string): string[] {
  const at = (part: string, pattern = '**/*') => ({ base: path.join(folder, part), pattern, negated: false });
  return new Scanner({ sources: [at('src'), at('shared'), at('desktop'), at('node_modules/@blocknote/shadcn')] }).scan();
}

/** What the app gets: the classes by what they set, what each of those overrides, and the states that are one though written apart. */
export function classTable(classes: string[], { twMerge, getDefaultConfig, createTailwindMerge }: Library) {
  const config = getDefaultConfig();
  let group = '';
  let slash = false;
  let parsed: Parsed;
  // The library does not say what a class sets. It looks up what that overrides, though, and here it looks in these.
  const ask = createTailwindMerge(() => ({
    ...config,
    cacheSize: 0,
    conflictingClassGroups: new Proxy(config.conflictingClassGroups, { get: (of, id: string) => ((group = id), of[id]) }),
    conflictingClassGroupModifiers: new Proxy(config.conflictingClassGroupModifiers, { get: (of, id: string) => ((slash = true), of[id]) }),
    experimentalParseClassName: ({ className, parseClassName }: { className: string; parseClassName: (name: string) => Parsed }) =>
      (parsed = parseClassName(className)),
  }));
  const rows = new Map<string, Set<string>>();
  const states = new Map<string, string[]>();
  const same: Record<string, string> = {};
  for (const name of classes) {
    group = '';
    slash = false;
    ask(name);
    if (!group) continue;
    // text-sm/6 sets the size, as text-sm does, and overrides the line height too.
    const id = slash ? `${group}/` : group;
    rows.set(id, (rows.get(id) ?? new Set()).add(parsed!.baseClassName));
    const state = parsed!.modifiers.map((modifier) => `${modifier}:`).join('');
    const alike = parsed!.modifiers.toSorted().join(':');
    const known = states.get(alike) ?? [];
    if (known.includes(state)) continue;
    states.set(alike, [...known, state]);
    // hover:focus: and focus:hover: are one state. The library knows when an order matters.
    const other = known.find((other) => twMerge(`${other}flex ${state}flex`) === `${state}flex`);
    if (other) same[state] = same[other] ?? other;
  }
  const overrides = (id: string): string[] => {
    const plain = id.replace(/\/$/, '');
    return [plain, ...(config.conflictingClassGroups[plain] ?? []), ...(plain === id ? [] : (config.conflictingClassGroupModifiers[plain] ?? []))];
  };
  const groups = [...rows.keys()];
  // A size that is only ever written with a line height is still a size.
  for (const id of rows.keys()) if (!groups.includes(overrides(id)[0])) groups.push(overrides(id)[0]);
  return {
    clash: groups.map((id) => overrides(id).flatMap((other) => (groups.includes(other) ? groups.indexOf(other) : []))),
    names: [...rows.values()].map((names) => {
      const [first, ...rest] = names;
      let start = first.slice(0, first.lastIndexOf('-') + 1);
      while (!rest.every((name) => name.startsWith(start))) start = start.slice(0, start.slice(0, -1).lastIndexOf('-') + 1);
      return [start, ...[...names].map((name) => name.slice(start.length))].join(' ');
    }),
    same,
  };
}

/** The app's `tailwind-merge`. A class is looked up when it is first met, and a list of them that comes back is not merged again. */
export const mergerCode = ({ clash, names, same }: ReturnType<typeof classTable>) => `
const clash = ${JSON.stringify(clash)}, same = ${JSON.stringify(same)};
let sets;
const read = () => new Map(${JSON.stringify(names.join('\n'))}.split("\\n").flatMap((row, at) => {
  const [start, ...names] = row.split(" ");
  return names.map((name) => [start + name, at]);
}));
const states = new Map(), met = new Map(), merges = new Map();
function look(name) {
  let from = 0, depth = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && !depth) from = i + 1;
  }
  const base = name.slice(from), plain = base.replace(/^!|!$/, "");
  sets ??= read();
  let state = name.slice(0, from), at = sets.get(base);
  state = same[state] ?? state;
  if (at === undefined) at = sets.get(plain), state += "!";
  if (at === undefined) return null;
  if (!states.has(state)) states.set(state, states.size * clash.length);
  return clash[at].map((other) => states.get(state) + other);
}
export function twMerge(classes) {
  let merged = merges.get(classes);
  if (merged !== undefined) return merged;
  const names = classes.trim().split(/\\s+/), taken = [];
  merged = "";
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i];
    let over = met.get(name);
    if (over === undefined) met.set(name, over = look(name));
    if (over) {
      if (taken.includes(over[0])) continue;
      taken.push(...over);
    }
    merged = merged ? name + " " + merged : name;
  }
  if (merged === classes) merged = classes;
  if (merges.size === 500) merges.clear();
  merges.set(classes, merged);
  return merged;
}
`;

/** Gives a build the answers in place of the library. */
export function classMerge(folder: string): Plugin {
  const mark = '\0class-merge:';
  let classes: string[] | undefined;
  return {
    name: 'krnl-class-merge',
    apply: 'build',
    enforce: 'pre',
    async resolveId(id, importer) {
      // The editor's own version has its own answers.
      if (id === 'tailwind-merge') return mark + (await this.resolve(id, importer, { skipSelf: true }))!.id;
    },
    async load(id) {
      if (!id.startsWith(mark)) return;
      const library = (await import(pathToFileURL(id.slice(mark.length)).href)) as Library;
      return mergerCode(classTable((classes ??= classesIn(folder)), library));
    },
  };
}

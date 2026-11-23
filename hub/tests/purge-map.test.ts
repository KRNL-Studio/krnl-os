// The cascade map (convex/lib/purge.ts) says how every table is deleted. It must stay true of the schema:
// a new table, index or field that the map does not know about fails here, before anything is deleted wrongly.
import { describe, expect, test } from 'vitest';
import schema from '../convex/schema';
import { ROOTS, cascade, edgesOf, engineTables, reachableFrom, type Entry, type Link } from '../convex/lib/purge';
import { MEDIA_TABLES } from '../convex/lib/media';
import { exportable, hopsFrom } from '../convex/lib/exportWalk';
import { readers } from '../convex/lib/exportRows';
import { HISTORY_EXPORT } from '../convex/history';
import { NOT_A_SECRET, SECRET_NAME, pathsIn } from './exportSecrets';
import { allTables } from '../server/engine/registry';

type Validator = { type: string; tableName?: string; value?: unknown };
type Field = { fieldType: Validator; optional: boolean };
type TableDef = {
  validator: { json: Validator };
  export(): { indexes: { indexDescriptor: string; fields: string[] }[] };
};

const tables = (schema as unknown as { tables: Record<string, TableDef> }).tables;
const names = Object.keys(tables);
const fieldsOf = (table: string) => (tables[table].validator.json.value ?? {}) as Record<string, Field>;
const entries = Object.entries(cascade) as [string, Entry][];

/** The tables a validator holds ids of, at any depth. */
function idsIn(v: Validator, out = new Set<string>()): Set<string> {
  if (v.type === 'id') out.add(v.tableName!);
  else if (v.type === 'object')
    for (const f of Object.values(v.value as Record<string, { fieldType: Validator }>)) idsIn(f.fieldType, out);
  else if (v.type === 'array') idsIn(v.value as Validator, out);
  else if (v.type === 'union') for (const x of v.value as Validator[]) idsIn(x, out);
  else if (v.type === 'record') idsIn((v.value as { fieldType: Validator }).fieldType, out);
  return out;
}
const holds = (table: string, field: string, target: string) =>
  !!fieldsOf(table)[field] && idsIn(fieldsOf(table)[field].fieldType).has(target);
const links = (): { child: string; link: Link }[] =>
  entries.flatMap(([child, e]) => e.parents.map((link) => ({ child, link })));
const rootTables = Object.values(ROOTS) as string[];

describe('the cascade map covers the schema', () => {
  test('every table in schema.ts is in the map, and the map names no other', () => {
    expect(names.filter((n) => !(n in cascade))).toEqual([]);
    expect(Object.keys(cascade).filter((n) => !names.includes(n))).toEqual([]);
  });

  test('every table the engine adds is accounted for', () => {
    const added = allTables()
      .map((t) => t.key)
      .filter((k) => !names.includes(k));
    expect(Object.keys(engineTables).sort()).toEqual(added.sort());
  });

  test('every table is reached from a root, unless it says why it belongs to none', () => {
    const reached = new Set<string>(rootTables.flatMap((t) => [...reachableFrom(t as never)]));
    const lost = entries.filter(([name, e]) => !reached.has(name) && !e.unowned).map(([name]) => name);
    expect(lost).toEqual([]);
    // And one that says it is unowned really is.
    expect(entries.filter(([name, e]) => e.unowned && reached.has(name)).map(([name]) => name)).toEqual([]);
  });

  test('the roots are the roots, and match the log', () => {
    const declared = Object.fromEntries(entries.filter(([, e]) => e.root).map(([name, e]) => [e.root, name]));
    expect(declared).toEqual(ROOTS);
    const kinds = ((fieldsOf('deletions').kind.fieldType.value as Validator[]).map((v) => v.value) as string[]).sort();
    expect(kinds).toEqual(Object.keys(ROOTS).sort());
  });
});

describe('the map says what the schema says', () => {
  test('every link names a real index, led by the fields it fixes, and fields that hold the parent', () => {
    for (const { child, link } of links()) {
      if ('held' in link) continue;
      const where = `${child} from ${link.parent} through ${link.index}`;
      const index = tables[child].export().indexes.find((i) => i.indexDescriptor === link.index);
      expect(index, `${where}: no such index`).toBeDefined();
      const fixed = Object.keys(link.eq);
      expect(
        index!.fields.slice(0, fixed.length),
        `${where}: the index must start with the fields the link fixes`,
      ).toEqual(fixed);
      for (const [field, from] of Object.entries(link.eq)) {
        // The value is the parent's own id, or one of its fields of the same kind (its workspace).
        const target =
          from === '_id' ? link.parent : [...idsIn(fieldsOf(link.parent)[from]?.fieldType ?? { type: 'any' })][0];
        expect(target, `${where}: ${link.parent} has no field ${from}`).toBeDefined();
        expect(holds(child, field, target), `${where}: ${child}.${field} does not hold a ${target} id`).toBe(true);
      }
    }
  });

  test('a held link names a field of the parent that holds the child', () => {
    for (const { child, link } of links()) {
      if (!('held' in link)) continue;
      expect(holds(link.parent, link.held, child), `${link.parent}.${link.held} does not hold a ${child} id`).toBe(
        true,
      );
    }
  });

  test('a link that keeps rows says why', () => {
    for (const { child, link } of links()) if ('keep' in link) expect(link.keep?.length, child).toBeGreaterThan(10);
  });

  test('the files a row holds are the stored files in its fields, and the media tables are the ones that hold them', () => {
    const holding = (table: string) =>
      Object.keys(fieldsOf(table))
        .filter((f) => holds(table, f, '_storage'))
        .sort();
    for (const [name, e] of entries) expect([...(e.files ?? [])].sort(), name).toEqual(holding(name));
    expect(
      entries
        .filter(([, e]) => e.files)
        .map(([name]) => name)
        .sort(),
    ).toEqual([...MEDIA_TABLES].sort());
  });

  test('a table points at a deletable thing only through a link, always beneath it, or with a reason', () => {
    const unsaid: string[] = [];
    for (const [table, entry] of entries) {
      for (const field of Object.keys(fieldsOf(table))) {
        for (const target of idsIn(fieldsOf(table)[field].fieldType)) {
          if (!rootTables.includes(target)) continue;
          const linked = entry.parents.some((l) => l.parent === target && ('held' in l ? false : field in l.eq));
          const held = cascade[target as keyof typeof cascade].parents.some(
            (l) => 'held' in l && l.parent === table && l.held === field,
          );
          // Beneath its target, the row is removed with it whichever field it is found by. But only if the field is always
          // there: a row can leave an optional one empty, and then it is found by nothing. A row pointing at its own table needs a link.
          const beneath =
            table !== target && !fieldsOf(table)[field].optional && reachableFrom(target as never).has(table as never);
          if (!linked && !held && !beneath && !(field in (entry.references ?? {})))
            unsaid.push(`${table}.${field} -> ${target}`);
        }
      }
    }
    expect(unsaid).toEqual([]);
  });

  test('a reference names a field that points at something deletable, and says what becomes of it', () => {
    for (const [table, entry] of entries) {
      for (const [field, why] of Object.entries(entry.references ?? {})) {
        expect(
          [...(fieldsOf(table)[field] ? idsIn(fieldsOf(table)[field].fieldType) : [])].some((t) =>
            rootTables.includes(t),
          ),
          `${table}.${field}`,
        ).toBe(true);
        expect(why.length, `${table}.${field}`).toBeGreaterThan(10);
      }
    }
  });
});

describe('what each root takes with it', () => {
  const carrying = (field: string) => names.filter((n) => field in fieldsOf(n));

  test('a project reaches every table that carries a projectId', () => {
    expect(carrying('projectId').sort()).toEqual([
      'boards',
      'changelogEntries',
      'channels',
      'databases',
      'docs',
      'folders',
      'githubConnectionAttempts',
      'githubLinks',
      'githubProposals',
      'githubRepos',
      'githubStrays',
      'grants',
      'issueMoves',
      'issueViews',
      'issues',
      'pins',
      'releaseFeedQueue',
      'releaseFeeds',
      'releaseSends',
      'retiredKeys',
      'roomCodes',
      'runs',
      'sites',
      'whatsTrueEvents',
      'whatsTrueLinks',
      'workingRules',
    ]);
    const reached = reachableFrom('projects');
    expect(carrying('projectId').filter((n) => !reached.has(n as never))).toEqual([]);
  });

  test('a workspace reaches every table that carries a workspaceId', () => {
    const reached = reachableFrom('workspaces');
    expect(carrying('workspaceId').filter((n) => !reached.has(n as never))).toEqual([]);
  });

  test('an account reaches its History and its connections, and keeps its members', () => {
    const reached = reachableFrom('users');
    for (const n of [
      'historySessions',
      'historyNodes',
      'historyMessages',
      'historyItems',
      'mcpGrants',
      'mcpCodes',
      'mcpTokens',
    ])
      expect(reached.has(n as never), n).toBe(true);
    expect(reached.has('members' as never)).toBe(false);
    expect(
      carrying('userId').filter(
        (n) => !reached.has(n as never) && !links().some((l) => l.child === n && l.link.parent === 'users'),
      ),
    ).toEqual([]);
  });

  test('an issue takes its media, pins and GitHub links with it, not only its description and activity', () => {
    const reached = reachableFrom('issues');
    for (const n of [
      'issueDescriptions',
      'issueActivity',
      'issueMedia',
      'pins',
      'githubLinks',
      'notifications',
      'runs',
    ])
      expect(reached.has(n as never), n).toBe(true);
  });

  test('every other root reaches what the design lists', () => {
    const takes: Record<string, string[]> = {
      docs: ['docs', 'docRevisions', 'docEdits', 'docLinks', 'docMedia', 'notifications'],
      databases: [
        'databaseRows',
        'databaseViews',
        'databaseComments',
        'databaseForms',
        'databaseChanges',
        'databaseConfirmations',
        'databaseRelationEdges',
        'databaseTemplates',
        'docs',
      ],
      boards: ['boardOps', 'boardMedia', 'boardComments'],
      channels: ['messages', 'notifications', 'runs'],
      messages: ['messages', 'notifications', 'runs'],
    };
    for (const [root, list] of Object.entries(takes))
      for (const n of list) expect(reachableFrom(root as never).has(n as never), `${root} -> ${n}`).toBe(true);
  });

  test('a message does not take its replies with it', () => {
    // A reply is reached from its channel and its workspace, never from the root of its thread.
    const below = (table: string) => edgesOf(table as never).map((e) => e.child as string);
    expect(below('messages')).not.toContain('messages');
    expect(below('channels')).toContain('messages');
    expect(below('workspaces')).toContain('messages');
    expect(cascade.messages.references).toHaveProperty('parentId');
  });

  test('every root has something beneath it', () => {
    for (const t of rootTables) expect(edgesOf(t as never).length, t).toBeGreaterThan(0);
  });
});

const exported = (scope: 'workspace' | 'personal') =>
  entries.filter(([, e]) => !('skip' in e.export) && e.export.in.includes(scope)).map(([name]) => name);

describe('the cascade map says what an export carries', () => {
  test('every table is either carried by an export or left out with a reason', () => {
    for (const [name, e] of entries) {
      if ('skip' in e.export) expect(e.export.skip.length, `${name}: say why it is left out`).toBeGreaterThan(10);
      else {
        expect(e.export.in.length, `${name}: carried by no export`).toBeGreaterThan(0);
        for (const scope of e.export.in) expect(['workspace', 'personal'], name).toContain(scope);
      }
    }
  });

  test('a field that never leaves is a real field of the table', () => {
    for (const [name, e] of entries) {
      if ('skip' in e.export) continue;
      for (const field of e.export.never) expect(fieldsOf(name)[field], `${name}.${field}`).toBeDefined();
    }
  });

  test('a field named like a secret is removed, or its table is left out, or it is on the list of names that are not secrets', () => {
    const open: string[] = [];
    for (const [name, e] of entries) {
      if ('skip' in e.export) continue;
      for (const { path, top } of pathsIn(tables[name].validator.json)) {
        const last = path.split('.').pop()!;
        if (SECRET_NAME.test(last) && !e.export.never.includes(top) && !NOT_A_SECRET[`${name}.${path}`])
          open.push(`${name}.${path}`);
      }
    }
    expect(open).toEqual([]);
    // And the list names nothing that is not there.
    for (const key of Object.keys(NOT_A_SECRET)) {
      const [table, ...path] = key.split('.');
      expect(
        pathsIn(tables[table].validator.json).some((p) => p.path === path.join('.')),
        key,
      ).toBe(true);
    }
  });

  test('every table a workspace export carries can be walked to from the workspace, without going through one that is left out', () => {
    const lost = exported('workspace').filter(
      (t) => t !== 'workspaces' && !hopsFrom('workspaces', t as never, exportable),
    );
    expect(lost).toEqual([]);
  });

  test("a person's own export carries their profile, memberships, History and what they wrote, and nothing more", () => {
    expect(exported('personal').sort()).toEqual(
      [
        'users',
        'workspaces',
        'members',
        'messages',
        'issueActivity',
        'databaseComments',
        'boardComments',
        'historySessions',
        'historyMessages',
        'historyItems',
      ].sort(),
    );
    expect([...HISTORY_EXPORT].sort()).toEqual(['historyItems', 'historyMessages', 'historySessions']);
    for (const t of HISTORY_EXPORT) expect(hopsFrom('users', t, exportable), t).not.toBeNull();
  });

  test('what a person wrote is picked out by a check that says which rows are theirs', () => {
    const wrote = ['messages', 'issueActivity', 'databaseComments', 'boardComments'];
    for (const t of wrote) {
      expect((readers as Record<string, { mine?: unknown }>)[t]?.mine, t).toBeTypeOf('function');
      expect(hopsFrom('workspaces', t as never, exportable), t).not.toBeNull();
    }
    // Only those: a reader that picks out "mine" on any other table would put rows in a personal export by accident.
    const picking = Object.entries(readers)
      .filter(([, r]) => r.mine)
      .map(([t]) => t)
      .sort();
    expect(picking).toEqual([...wrote].sort());
  });

  test('a reader is for a table an export carries, and only a carried table makes files', () => {
    for (const [t, r] of Object.entries(readers)) {
      expect(exportable(t as never), `${t} has a reader but is left out of exports`).toBe(true);
      if (r.file) expect(MEDIA_TABLES, t).toContain(t);
    }
    // Every media table makes its file, so attachments are not forgotten when a table is added.
    for (const t of MEDIA_TABLES)
      expect((readers as Record<string, { file?: unknown }>)[t]?.file, t).toBeTypeOf('function');
  });
});

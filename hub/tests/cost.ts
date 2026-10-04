/// <reference types="vite/client" />
// Counts what a function body reads and writes: documents and their JSON bytes.
// Convex bills database I/O by the bytes of every document read or written, so
// this is a close stand-in for what a call costs in production.
import type { GenericMutationCtx } from 'convex/server';
import type { DataModel } from '../convex/_generated/dataModel';

export type Cost = { reads: number; readBytes: number; writes: number; writeBytes: number };

const size = (doc: unknown) => (doc ? JSON.stringify(doc).length : 0);

/** Wrap a ctx so every document that comes back from the database is counted. */
export function counting<C extends GenericMutationCtx<DataModel>>(ctx: C): { ctx: C; cost: Cost } {
  const cost: Cost = { reads: 0, readBytes: 0, writes: 0, writeBytes: 0 };
  const seen = (doc: unknown) => {
    if (!doc) return doc;
    cost.reads++;
    cost.readBytes += size(doc);
    return doc;
  };
  const many = (docs: unknown[]) => {
    for (const d of docs) seen(d);
    return docs;
  };
  // A query is a chain of builders ending in take/collect/first/unique/paginate or iteration.
  const wrapQuery = (q: any): any =>
    new Proxy(q, {
      get(target, prop) {
        const v = target[prop];
        if (prop === Symbol.asyncIterator) {
          return () => {
            const it = target[Symbol.asyncIterator]();
            return { next: async () => { const r = await it.next(); if (!r.done) seen(r.value); return r; } };
          };
        }
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          const r = v.apply(target, args);
          if (prop === 'take' || prop === 'collect') return r.then(many);
          if (prop === 'first' || prop === 'unique') return r.then(seen);
          if (prop === 'paginate') return r.then((p: { page: unknown[] }) => (many(p.page), p));
          return wrapQuery(r);
        };
      },
    });
  const db = ctx.db as any;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (prop === 'get') return (...a: unknown[]) => v.apply(target, a).then(seen);
      if (prop === 'query') return (...a: unknown[]) => wrapQuery(v.apply(target, a));
      if (prop === 'insert' || prop === 'patch' || prop === 'replace') {
        return (...a: unknown[]) => {
          cost.writes++;
          cost.writeBytes += size(a[a.length - 1]);
          return v.apply(target, a);
        };
      }
      if (prop === 'delete') return (...a: unknown[]) => (cost.writes++, v.apply(target, a));
      return v.bind(target);
    },
  });
  return { ctx: { ...ctx, db: wrapped } as C, cost };
}

export const kb = (c: Cost) => `${c.reads} docs read (${(c.readBytes / 1024).toFixed(1)} KB), ${c.writes} writes (${(c.writeBytes / 1024).toFixed(1)} KB)`;

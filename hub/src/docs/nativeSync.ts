import { makeFunctionReference } from 'convex/server';
import { collab, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { EditorState } from '@tiptap/pm/state';
import { Step, Transform } from '@tiptap/pm/transform';
import type { Node, Schema } from '@tiptap/pm/model';

export type NativeSnapshot = { kind: 'snapshot'; baseToken: string; version: number; content: string | null };
type NativeSteps = {
  kind: 'steps';
  baseToken: string;
  version: number;
  steps: string[];
  clientIds: (string | number)[];
};
type NativeChanges = NativeSnapshot | NativeSteps;
type NativeRequest = { id: string; baseToken: string; requestId: string; clientId: string; steps: string[] };
type NativeReply = NativeChanges | { kind: 'accepted'; baseToken: string };

export const nativeRead = makeFunctionReference<
  'query',
  { id: string; baseToken?: string },
  { kind: 'standalone' } | NativeChanges
>('prosemirror:nativeRead');
export const nativeSubmit = makeFunctionReference<'mutation', NativeRequest, NativeReply>('prosemirror:nativeSubmit');

type DraftStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Draft = {
  format: 1;
  baseToken: string;
  baseContent: string;
  draftContent: string;
  steps: string[];
  request?: NativeRequest;
  conflict?: NativeSnapshot;
};

function parseDraft(text: string): Draft {
  const draft = JSON.parse(text) as Draft;
  if (
    draft.format !== 1 ||
    typeof draft.baseToken !== 'string' ||
    typeof draft.baseContent !== 'string' ||
    typeof draft.draftContent !== 'string' ||
    !Array.isArray(draft.steps) ||
    !draft.steps.every((s) => typeof s === 'string')
  ) {
    throw new Error('This device has an unreadable document draft');
  }
  return draft;
}

const contentOf = (doc: Node) => JSON.stringify(doc.toJSON());
const readContent = (schema: Schema, content: string) => schema.nodeFromJSON(JSON.parse(content));
const readSteps = (schema: Schema, steps: string[]) => steps.map((step) => Step.fromJSON(schema, JSON.parse(step)));

function applySteps(doc: Node, steps: Step[]) {
  const transform = new Transform(doc);
  for (const step of steps) transform.step(step);
  return transform.doc;
}

function snapshotSteps(base: Node, current: Node): Step[] {
  if (base.eq(current)) return [];
  const start = base.content.findDiffStart(current.content);
  const end = base.content.findDiffEnd(current.content);
  if (start === null || !end) throw new Error('Could not map document snapshot');
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  const change = new Transform(base).replace(start, end.a + overlap, current.slice(start, end.b + overlap));
  if (!change.doc.eq(current)) throw new Error('Could not reproduce document snapshot');
  return change.steps;
}

function rebase(base: Node, pending: Step[], over: Step[]) {
  let state = EditorState.create({ doc: base, plugins: [collab({ clientID: 'draft' })] });
  const local = state.tr;
  for (const step of pending) local.step(step);
  state = state.apply(local);
  if (over.length)
    state = state.apply(
      receiveTransaction(
        state,
        over,
        over.map(() => 'sync'),
      ),
    );
  const mapped = sendableSteps(state)?.steps ?? [];
  // The collaboration plugin normally drops steps it cannot map. Keep the entire draft in that case.
  if (mapped.length !== pending.length) throw new Error('Some pending edits could not be rebased');
  return { steps: mapped.map((step) => JSON.stringify(step.toJSON())), draftContent: contentOf(state.doc) };
}

function batch(steps: string[]) {
  let units = 0;
  let count = 0;
  for (const step of steps) {
    units += step.length;
    if (count === 1000 || units > 2_000_000) break;
    count++;
  }
  if (count === 0) throw new Error('A pending document edit exceeds the sync limit');
  return steps.slice(0, count);
}

/** A page's local journal. Remote changes take effect only after the new journal state is saved. */
export class NativeDocDraft {
  static #keyFor(id: string) {
    return `atlas.native-doc-draft.v1.${id}`;
  }

  static hasStoredDraft(storage: DraftStore, id: string) {
    return storage.getItem(NativeDocDraft.#keyFor(id)) !== null;
  }

  #draft: Draft;
  #stored: string | null;
  #key: string;
  #memoryOnly = false;

  constructor(
    private readonly schema: Schema,
    private readonly storage: DraftStore,
    private readonly id: string,
    initial: NativeSnapshot,
  ) {
    this.#key = NativeDocDraft.#keyFor(id);
    this.#stored = storage.getItem(this.#key);
    if (this.#stored !== null) {
      this.#draft = parseDraft(this.#stored);
      const request = this.#draft.request;
      if (
        request &&
        (request.id !== id ||
          request.baseToken !== this.#draft.baseToken ||
          typeof request.requestId !== 'string' ||
          typeof request.clientId !== 'string' ||
          !Array.isArray(request.steps) ||
          request.steps.length === 0 ||
          !request.steps.every((step, at) => step === this.#draft.steps[at]))
      ) {
        throw new Error('This device has an unreadable document request');
      }
    } else {
      if (initial.content === null) throw new Error('Document is being initialized');
      this.#draft = {
        format: 1,
        baseToken: initial.baseToken,
        baseContent: initial.content,
        draftContent: initial.content,
        steps: [],
      };
    }
  }

  get content() {
    return this.#draft.draftContent;
  }

  get baseToken() {
    return this.#draft.baseToken;
  }

  get pending() {
    return this.#draft.steps.length > 0;
  }

  get conflicted() {
    return this.#draft.conflict !== undefined;
  }

  get memoryOnly() {
    return this.#memoryOnly;
  }

  #save(next: Draft) {
    if (this.storage.getItem(this.#key) !== this.#stored) {
      throw new Error('A different editor has saved a draft for this page');
    }
    if (next.steps.length || next.conflict) {
      const text = JSON.stringify(next);
      this.storage.setItem(this.#key, text);
      this.#stored = text;
    } else if (this.#stored !== null) {
      this.storage.removeItem(this.#key);
      this.#stored = null;
    }
    this.#draft = next;
    this.#memoryOnly = false;
  }

  append(steps: Step[], doc: Node) {
    if (!steps.length) return;
    const next = {
      ...this.#draft,
      steps: [...this.#draft.steps, ...steps.map((step) => JSON.stringify(step.toJSON()))],
      draftContent: contentOf(doc),
    };
    // The editor has already applied these steps. Keep them in memory as well if storage is full.
    this.#draft = next;
    this.#memoryOnly = true;
    this.#save(next);
  }

  request(newId: () => string): NativeRequest | null {
    const current = this.#draft;
    if (!this.pending || this.conflicted) return null;
    if (current.request) {
      this.#save(current);
      return current.request;
    }
    const requestId = newId();
    const request = {
      id: this.id,
      baseToken: current.baseToken,
      requestId,
      clientId: requestId,
      steps: batch(current.steps),
    };
    this.#save({ ...current, request });
    return request;
  }

  receive(result: NativeReply, request?: NativeRequest) {
    const current = this.#draft;
    if (request && current.request?.requestId !== request.requestId) return;
    if (result.kind === 'accepted') {
      if (!request) throw new Error('Unexpected document step receipt');
      const doc = applySteps(readContent(this.schema, current.baseContent), readSteps(this.schema, request.steps));
      this.#save({
        ...current,
        baseToken: result.baseToken,
        baseContent: contentOf(doc),
        steps: current.steps.slice(request.steps.length),
        request: undefined,
      });
      return;
    }
    // A read while a request has an unknown outcome cannot confirm or replace that request.
    if (current.conflict) {
      if (current.conflict.content === null && result.kind === 'snapshot' && result.content !== null) {
        this.#save({ ...current, conflict: result });
      }
      return;
    }
    if (current.request && !request) return;
    if (result.kind === 'snapshot' && result.content === null && !this.pending) {
      throw new Error('Document is being initialized');
    }
    const base = readContent(this.schema, current.baseContent);
    const target =
      result.kind === 'steps'
        ? applySteps(base, readSteps(this.schema, result.steps))
        : result.content !== null
          ? readContent(this.schema, result.content)
          : null;
    if (!target && result.kind === 'snapshot') {
      this.#save({ ...current, request: undefined, conflict: result });
      return;
    }
    if (!target) return;
    const next: Draft = {
      format: 1,
      baseToken: result.baseToken,
      baseContent: contentOf(target),
      draftContent: contentOf(target),
      steps: [],
    };
    if (this.pending) {
      try {
        const over = result.kind === 'steps' ? readSteps(this.schema, result.steps) : snapshotSteps(base, target);
        Object.assign(next, rebase(base, readSteps(this.schema, current.steps), over));
      } catch {
        this.#save({
          ...current,
          request: undefined,
          conflict: {
            kind: 'snapshot',
            baseToken: result.baseToken,
            version: result.version,
            content: contentOf(target),
          },
        });
        return;
      }
    }
    this.#save(next);
  }

  useSyncedVersion() {
    const target = this.#draft.conflict;
    if (target?.content == null) return;
    this.#save({
      format: 1,
      baseToken: target.baseToken,
      baseContent: target.content,
      draftContent: target.content,
      steps: [],
    });
  }

  canUseSyncedVersion() {
    return this.#draft.conflict?.content != null;
  }
}

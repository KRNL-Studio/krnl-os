import { makeFunctionReference } from 'convex/server';
import { collab, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { EditorState, Plugin, type Transaction } from '@tiptap/pm/state';
import { Step, Transform } from '@tiptap/pm/transform';
import { ConvexError } from 'convex/values';
import type { Node, Schema } from '@tiptap/pm/model';

export type NativeSnapshot = { kind: 'snapshot'; baseToken: string; version: number; content: string | null };
type NativeSteps = {
  kind: 'steps';
  baseToken: string;
  version: number;
  steps: string[];
  clientIds: (string | number)[];
};
type NativeChanges = NativeSnapshot | NativeSteps | { kind: 'waiting'; baseToken: string };
type NativeRequest = { id: string; baseToken: string; requestId: string; clientId: string; steps: string[] };
type NativeReply = NativeChanges | { kind: 'accepted'; baseToken: string };

export const nativeRead = makeFunctionReference<
  'query',
  { id: string; baseToken?: string },
  { kind: 'standalone' } | NativeChanges
>('prosemirror:nativeRead');
export const nativeSubmit = makeFunctionReference<'mutation', NativeRequest, NativeReply>('prosemirror:nativeSubmit');

type ProfileDrafts = { user: string; sessions: string[]; draft: string | null };
export const nativeDrafts = makeFunctionReference<'query', { id: string; session?: string }, ProfileDrafts>(
  'prosemirror:nativeDrafts',
);
export const nativeSaveDraft = makeFunctionReference<
  'mutation', { id: string; session: string; draft: string | null; previous?: string }, null
>('prosemirror:nativeSaveDraft');

export type DraftStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Synchronously keep the in-flight journal and the browser fallback. Flush exact versions to the profile. */
export class ProfileDraftBackup implements DraftStore {
  #pending: { key: string; value: string | null } | undefined;
  #saving = Promise.resolve();
  #browserSaved = true;
  #profileSaved = false;

  constructor(private readonly storage: DraftStore, private readonly persist: (value: string | null) => Promise<unknown>) {}

  get memoryOnly() {
    return this.#pending !== undefined && this.#pending.value !== null && !this.#browserSaved && !this.#profileSaved;
  }

  getItem(key: string) {
    if (this.#pending?.key === key) return this.#pending.value;
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  seed(key: string, value: string) {
    this.#pending = { key, value };
    this.#browserSaved = false;
  }

  setItem(key: string, value: string) {
    this.#stage(key, value);
  }

  removeItem(key: string) {
    this.#stage(key, null);
  }

  #stage(key: string, value: string | null) {
    this.#pending = { key, value };
    this.#browserSaved = false;
    this.#profileSaved = false;
    try {
      if (value === null) this.storage.removeItem(key);
      else this.storage.setItem(key, value);
      this.#browserSaved = true;
    } catch {
      // The native profile is also available if browser storage is full or disabled.
    }
  }

  flush() {
    const save = this.#saving.then(async () => {
      const pending = this.#pending;
      if (!pending || this.#profileSaved) return;
      await this.persist(pending.value);
      if (this.#pending === pending && this.#browserSaved) this.#pending = undefined;
      else if (this.#pending === pending) this.#profileSaved = true;
    });
    this.#saving = save.catch(() => undefined);
    return save;
  }
}

type Draft = {
  format: 1;
  baseToken: string;
  baseContent: string;
  draftContent: string;
  steps: string[];
  request?: NativeRequest;
  conflict?: NativeSnapshot;
  rejected?: boolean;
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

/** Keep one history map per local step until the native base confirms it. */
export function nativeHistoryPlugin() {
  return new Plugin({ historyPreserveItems: true });
}

function rebase(base: Node, pending: Step[], over: Step[], mounted?: EditorState) {
  let state = EditorState.create({ doc: base, plugins: [collab({ clientID: 'draft' })] });
  const local = state.tr;
  for (const step of pending) local.step(step);
  state = state.apply(local);
  let transaction: Transaction | undefined;
  if (over.length) {
    const received = receiveTransaction(state, over, over.map(() => 'sync'));
    state = state.apply(received);
    if (mounted) {
      if (!received.before.eq(mounted.doc)) throw new Error('The mounted editor has a different draft');
      received.setSelection(mounted.selection.map(received.doc, received.mapping));
      transaction = received;
    }
  }
  const mapped = sendableSteps(state)?.steps ?? [];
  // The collaboration plugin normally drops steps it cannot map. Keep the entire draft in that case.
  if (mapped.length !== pending.length) throw new Error('Some pending edits could not be rebased');
  return {
    steps: mapped.map((step) => JSON.stringify(step.toJSON())),
    draftContent: contentOf(state.doc),
    transaction,
  };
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
  static keyFor(id: string, session: string) {
    return `atlas.native-doc-draft.v1.${id}.${session}`;
  }

  #draft: Draft;
  #stored: string | null;
  #key: string;
  #memoryOnly = false;

  constructor(
    private readonly schema: Schema,
    private readonly storage: DraftStore,
    private readonly id: string,
    session: string,
    initial: NativeSnapshot | null,
  ) {
    this.#key = NativeDocDraft.keyFor(id, session);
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
      if (!initial?.content) throw new Error('Document is being initialized');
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

  get rejected() {
    return this.#draft.rejected === true;
  }

  #save(next: Draft) {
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

  #record(next: Draft) {
    this.#draft = next;
    this.#memoryOnly = next.steps.length > 0;
    this.#save(next);
  }

  append(steps: Step[], doc: Node) {
    if (!steps.length) return;
    if (this.rejected) {
      this.#correct(doc);
      return;
    }
    this.#record({
      ...this.#draft,
      steps: [...this.#draft.steps, ...steps.map((step) => JSON.stringify(step.toJSON()))],
      draftContent: contentOf(doc),
    });
  }

  #correct(doc: Node) {
    const base = readContent(this.schema, this.#draft.baseContent);
    const transform = new Transform(base);
    if (!base.eq(doc)) transform.replaceWith(0, base.content.size, doc.content);
    this.#record({
      ...this.#draft,
      draftContent: contentOf(doc),
      rejected: false,
      request: undefined,
      steps: transform.steps.map((step) => JSON.stringify(step.toJSON())),
    });
  }

  request(newId: () => string, clientId?: string): NativeRequest | null {
    const current = this.#draft;
    if (!this.pending || this.conflicted || this.rejected) return null;
    const request = current.request ?? (() => {
      const requestId = newId();
      return {
        id: this.id,
        baseToken: current.baseToken,
        requestId,
        clientId: clientId ?? requestId,
        steps: batch(current.steps),
      };
    })();
    try {
      this.#record({ ...current, request });
    } catch {
      // Try the local core even when the only pending copy is in memory.
    }
    return request;
  }

  reject(request: NativeRequest) {
    if (this.#draft.request?.requestId !== request.requestId) return;
    if (this.#draft.steps.length > request.steps.length) {
      this.#correct(readContent(this.schema, this.#draft.draftContent));
    } else {
      this.#record({ ...this.#draft, request: undefined, rejected: true });
    }
  }

  receive(result: NativeReply, request?: NativeRequest, mounted?: EditorState): Transaction | undefined {
    const current = this.#draft;
    if (request && current.request?.requestId !== request.requestId) return;
    if (result.kind === 'waiting') return;
    if (result.kind === 'accepted') {
      if (!request) throw new Error('Unexpected document step receipt');
      const doc = applySteps(readContent(this.schema, current.baseContent), readSteps(this.schema, request.steps));
      this.#record({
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
    let transaction: Transaction | undefined;
    try {
      if (result.kind === 'steps') {
        const mapped = rebase(base, readSteps(this.schema, current.steps), readSteps(this.schema, result.steps), mounted);
        next.steps = mapped.steps;
        next.draftContent = mapped.draftContent;
        transaction = mapped.transaction;
      } else if (this.pending) {
        if (result.baseToken !== current.baseToken || !base.eq(target)) {
          throw new Error('The snapshot has no verified position maps');
        }
        next.steps = current.steps;
        next.draftContent = current.draftContent;
      }
      next.rejected = current.rejected;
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
    this.#save(next);
    return transaction;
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

export async function submitNativeDraft(
  draft: NativeDocDraft,
  newId: () => string,
  submit: (request: NativeRequest) => Promise<NativeReply>,
  state?: () => EditorState,
  clientId?: string,
) {
  const request = draft.request(newId, clientId);
  if (!request) return;
  let result: NativeReply;
  try {
    result = await submit(request);
  } catch (error) {
    if (error instanceof ConvexError && error.data && typeof error.data === 'object' && 'code' in error.data) {
      if (['bad_request', 'forbidden', 'not_found'].includes(String(error.data.code))) draft.reject(request);
    }
    throw error;
  }
  return { result, transaction: draft.receive(result, request, state?.()) };
}

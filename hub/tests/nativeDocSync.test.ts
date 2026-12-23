import { describe, expect, it, vi } from 'vitest';
import { Schema, Slice, Fragment, type Node } from '@tiptap/pm/model';
import { ReplaceStep, Step } from '@tiptap/pm/transform';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { history, undo } from '@tiptap/pm/history';
import { NativeDocDraft, ProfileDraftBackup, nativeHistoryPlugin, submitNativeDraft, type NativeSnapshot } from '../src/docs/nativeSync';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});

function doc(text: string) {
  return schema.node('doc', null, [schema.node('paragraph', null, text ? schema.text(text) : undefined)]);
}

function snapshot(baseToken: string, value: Node): NativeSnapshot {
  return { kind: 'snapshot', baseToken, version: 1, content: JSON.stringify(value.toJSON()) };
}

function replace(from: number, to: number, text = '') {
  return new ReplaceStep(from, to, text ? new Slice(Fragment.from(schema.text(text)), 0, 0) : Slice.empty);
}

function applied(before: Node, step: Step) {
  const result = step.apply(before);
  if (!result.doc) throw new Error(result.failed ?? 'Missing result');
  return result.doc;
}

function text(draft: NativeDocDraft) {
  return schema.nodeFromJSON(JSON.parse(draft.content)).textContent;
}

function fixture(initial = doc('abcd')) {
  const data = new Map<string, string>();
  let writable = true;
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (!writable) throw new Error('Storage unavailable');
      data.set(key, value);
    },
    removeItem: (key: string) => data.delete(key),
  };
  return {
    data,
    failWrites: () => {
      writable = false;
    },
    open: (view: NativeSnapshot | null = snapshot('initial', initial), session = 'tab-a') =>
      new NativeDocDraft(schema, storage, 'page', session, view),
  };
}

function append(draft: NativeDocDraft, step: Step) {
  draft.append([step], applied(schema.nodeFromJSON(JSON.parse(draft.content)), step));
}

describe('native document sync', () => {
  it('reopens on its saved base and resends exactly the request whose reply was lost', () => {
    const f = fixture();
    const first = f.open();
    append(first, replace(2, 2, 'X'));
    const request = first.request(() => 'request-one')!;
    append(first, replace(6, 6, 'Y'));

    const reopened = f.open(snapshot('different-history', doc('peer')));
    expect(reopened.baseToken).toBe('initial');
    expect(text(reopened)).toBe('aXbcdY');
    expect(reopened.request(() => 'must-reuse')).toEqual(request);
    reopened.receive({ kind: 'accepted', baseToken: 'after-one' }, request);
    const remaining = reopened.request(() => 'request-two')!;
    expect(remaining.baseToken).toBe('after-one');
    expect(remaining.steps).toHaveLength(1);
    expect(remaining.requestId).toBe('request-two');
    reopened.receive({ kind: 'accepted', baseToken: 'after-two' }, remaining);
    expect(text(reopened)).toBe('aXbcdY');
    expect(f.data.size).toBe(0);
  });

  it('rebases all pending steps over verified remote steps before sending again', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(3, 3, 'X'));
    append(draft, replace(4, 4, 'Y'));
    const original = draft.request(() => 'old')!;
    const remote = replace(1, 1, 'R');
    draft.receive(
      {
        kind: 'steps',
        baseToken: 'remote',
        version: 2,
        steps: [JSON.stringify(remote.toJSON())],
        clientIds: ['peer'],
      },
      original,
    );
    expect(text(draft)).toBe('RabXYcd');
    expect(f.open().baseToken).toBe('remote');
    const rebased = draft.request(() => 'new')!;
    expect(rebased.requestId).toBe('new');
    expect(rebased.baseToken).toBe('remote');
    expect(rebased.steps.map((step) => JSON.parse(step).from)).toEqual([4, 5]);
  });

  it('keeps typing when a repeated snapshot makes the position ambiguous', () => {
    const f = fixture(doc('aa'));
    const draft = f.open();
    append(draft, replace(2, 2, 'X'));
    draft.receive(snapshot('same-version-other-set', doc('aaa')), draft.request(() => 'old')!);
    expect(draft.conflicted).toBe(true);
    expect(text(f.open())).toBe('aXa');
  });

  it('keeps the original draft recoverable when a merged snapshot deletes a pending edit position', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(3, 3, 'L'));
    draft.receive(
      snapshot('fork', doc('ad')),
      draft.request(() => 'old')!,
    );
    expect(draft.conflicted).toBe(true);
    expect(draft.request(() => 'do not send')).toBeNull();
    const restored = f.open(snapshot('fork', doc('ad')));
    expect(restored.conflicted).toBe(true);
    expect(text(restored)).toBe('abLcd');
    expect(restored.baseToken).toBe('initial');
    restored.useSyncedVersion();
    expect(text(restored)).toBe('ad');
    expect(restored.pending).toBe(false);
    expect(f.data.size).toBe(0);
  });

  it('does not install a snapshot if persisting the rebased draft fails', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(5, 5, 'L'));
    const request = draft.request(() => 'retry')!;
    f.failWrites();
    const remote = replace(1, 1, 'R');
    expect(() => draft.receive({
      kind: 'steps', baseToken: 'remote', version: 2, steps: [JSON.stringify(remote.toJSON())], clientIds: ['peer'],
    }, request)).toThrow('Storage unavailable');
    expect(text(draft)).toBe('abcdL');
    expect(draft.baseToken).toBe('initial');
    expect(text(f.open())).toBe('abcdL');
  });

  it('can reopen a saved draft while the peer snapshot is unavailable', () => {
    const f = fixture();
    const first = f.open();
    append(first, replace(5, 5, 'L'));
    const request = first.request(() => 'retry')!;
    const unavailable = { kind: 'snapshot', baseToken: 'waiting', version: 0, content: null } as const;
    const reopened = f.open(unavailable);
    reopened.receive(unavailable, request);
    expect(reopened.conflicted).toBe(true);
    expect(reopened.canUseSyncedVersion()).toBe(false);
    expect(text(f.open(unavailable))).toBe('abcdL');
    reopened.receive(snapshot('arrived', doc('peer')));
    expect(reopened.canUseSyncedVersion()).toBe(true);
    expect(text(reopened)).toBe('abcdL');
  });

  it('recovers each tab independently after the other acknowledges its journal', () => {
    const f = fixture();
    const first = f.open();
    append(first, replace(5, 5, '1'));
    const request = first.request(() => 'first')!;
    const second = f.open(undefined, 'tab-b');
    first.receive({ kind: 'accepted', baseToken: 'done' }, request);
    append(second, replace(5, 5, '2'));
    expect(text(f.open(undefined, 'tab-b'))).toBe('abcd2');
    expect(second.memoryOnly).toBe(false);
    expect(text(f.open())).toBe('abcd');
  });

  it('recovers a draft and retains an uncertain receipt while a Yjs dependency is missing', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(5, 5, 'X'));
    const request = draft.request(() => 'pending')!;
    draft.receive({ kind: 'waiting', baseToken: 'partial' }, request);
    const reopened = f.open(null);
    expect(text(reopened)).toBe('abcdX');
    expect(reopened.request(() => 'must-reuse')).toEqual(request);
  });

  it('retires a definitely rejected prefix and sends corrected typing after undo', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(5, 5, 'bad'));
    const first = draft.request(() => 'rejected')!;
    draft.reject(first);
    expect(draft.request(() => 'blocked')).toBeNull();
    const restored = f.open();
    append(restored, replace(5, 8));
    expect(restored.pending).toBe(false);
    append(restored, replace(5, 5, 'safe'));
    const retry = restored.request(() => 'corrected')!;
    expect(retry.baseToken).toBe(first.baseToken);
    expect(retry.requestId).toBe('corrected');
    expect(text(restored)).toBe('abcdsafe');
    expect(retry.steps).toHaveLength(1);
  });

  it('tries loopback with the browser reporting offline and draft storage unavailable', async () => {
    const f = fixture();
    const draft = f.open();
    f.failWrites();
    expect(() => append(draft, replace(5, 5, 'X'))).toThrow();
    const online = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      let sent = false;
      await submitNativeDraft(draft, () => 'offline', async () => {
        sent = true;
        throw new Error('loopback failed');
      }).catch(() => undefined);
      expect(sent).toBe(true);
      expect(draft.memoryOnly).toBe(true);
    } finally {
      if (online) Object.defineProperty(navigator, 'onLine', online);
      else Reflect.deleteProperty(navigator, 'onLine');
    }
  });

  it('recovers the exact request from the profile on a different browser origin', async () => {
    let profile: string | null = null;
    const oldOrigin = new ProfileDraftBackup({
      getItem: () => null,
      setItem: () => { throw new Error('Original browser storage unavailable'); },
      removeItem: () => {},
    }, async (raw) => { profile = raw; });
    const draft = new NativeDocDraft(schema, oldOrigin, 'page', 'session-a', snapshot('base', doc('abcd')));
    append(draft, replace(5, 5, 'X'));
    const request = draft.request(() => 'same-id')!;
    expect(oldOrigin.memoryOnly).toBe(true);
    await oldOrigin.flush();
    expect(oldOrigin.memoryOnly).toBe(false);

    const otherOrigin = new ProfileDraftBackup({
      getItem: () => null, setItem: () => {}, removeItem: () => {},
    }, async () => {});
    expect(profile).not.toBeNull();
    otherOrigin.setItem(NativeDocDraft.keyFor('page', 'session-b'), profile!);
    const reopened = new NativeDocDraft(schema, otherOrigin, 'page', 'session-b', null);
    expect(text(reopened)).toBe('abcdX');
    expect(reopened.request(() => 'must-reuse')).toEqual(request);
  });

  it.each(['saved', 'pending'] as const)(
    'applies verified changes in a mounted editor and preserves caret and undo (%s)',
    { timeout: 120_000 },
    async (local) => {
      const { Window } = await import('happy-dom');
      const win = new Window();
      vi.stubGlobal('document', win.document);
      vi.stubGlobal('window', win);
      const f = fixture();
      const draft = f.open();
      const mount = document.createElement('div');
      document.body.append(mount);
      const view = new EditorView(mount, {
        state: EditorState.create({ doc: doc('abcd'), plugins: [history(), nativeHistoryPlugin()] }),
      });
      try {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
        const typing = view.state.tr.insertText('X');
        view.dispatch(typing);
        draft.append(typing.steps, view.state.doc);
        if (local === 'saved') {
          const request = draft.request(() => 'local')!;
          draft.receive({ kind: 'accepted', baseToken: 'after-local' }, request);
        }
        const end = local === 'saved' ? 6 : 5;
        const remote = replace(end, end, 'Y');
        const transaction = draft.receive({
          kind: 'steps', baseToken: 'remote', version: 3,
          steps: [JSON.stringify(remote.toJSON())], clientIds: ['peer'],
        }, undefined, view.state);
        expect(transaction).toBeDefined();
        if (transaction) view.dispatch(transaction);
        expect(view.state.selection.from).toBe(3);
        expect(view.state.doc.textContent).toBe('aXbcdY');
        expect(undo(view.state, view.dispatch)).toBe(true);
        expect(view.state.doc.textContent).toBe('abcdY');
      } finally {
        view.destroy();
        mount.remove();
        vi.unstubAllGlobals();
        await win.happyDOM.close();
      }
    },
  );
});

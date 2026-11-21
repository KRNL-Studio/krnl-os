import { describe, expect, it } from 'vitest';
import { Schema, Slice, Fragment, type Node } from '@tiptap/pm/model';
import { ReplaceStep, Step } from '@tiptap/pm/transform';
import { NativeDocDraft, type NativeSnapshot } from '../src/docs/nativeSync';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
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
    open: (view = snapshot('initial', initial)) => new NativeDocDraft(schema, storage, 'page', view),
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

  it('maps disjoint pending steps over a merged snapshot with a different token', () => {
    const f = fixture();
    const draft = f.open();
    append(draft, replace(5, 5, 'L'));
    const request = draft.request(() => 'old')!;
    draft.receive(snapshot('same-version-other-set', doc('Rabcd')), request);
    expect(draft.conflicted).toBe(false);
    expect(text(draft)).toBe('RabcdL');
    expect(f.open().baseToken).toBe('same-version-other-set');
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
    expect(() => draft.receive(snapshot('remote', doc('Rabcd')), request)).toThrow('Storage unavailable');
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

  it('does not let an editor with an older journal overwrite the other draft', () => {
    const f = fixture();
    const first = f.open();
    const second = f.open();
    append(first, replace(5, 5, '1'));
    expect(() => append(second, replace(5, 5, '2'))).toThrow('different editor');
    expect(text(f.open())).toBe('abcd1');
    expect(text(second)).toBe('abcd2');
    expect(second.memoryOnly).toBe(true);
  });
});

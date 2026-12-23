import { WorkingIcon } from '@/components/WorkingIcon';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { filenameFromURL } from '@blocknote/core';
import { useBlockNoteEditor, type FilePanelProps } from '@blocknote/react';
import { Upload } from 'lucide-react';
import { useMutation } from 'convex/react';
import { api } from '../../shared/api';
import { fileId } from '@/knowledge/attachments';
import { DatabaseBlockContext } from './blockContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import type { DocumentEditor } from './databaseBlock';
import { fileProblem, roomBelow, uploadError, webLink } from './filePanelRoom';
import { caretAfter } from './startBody';

type BlockUpdate = Parameters<DocumentEditor['updateBlock']>[1];

// A choice outlives its panel. Reopening the same block must supersede a pending upload.
const choices = new WeakMap<DocumentEditor, Map<string, symbol>>();

/** The panel's Tab stops, in order: its controls that take the focus (a tab group's chosen tab only). */
function stops(panel: HTMLElement | null) {
  return [...(panel?.querySelectorAll<HTMLElement>('button, input, [tabindex]') ?? [])].filter(
    (el) => el.tabIndex >= 0 && !el.hasAttribute('disabled') && !(el instanceof HTMLInputElement && el.type === 'file'),
  );
}

/** What the panel calls each kind of file block. */
const KIND: Record<string, { a: string; noun: string; short: string }> = {
  image: { a: 'an image', noun: 'Image', short: 'image' },
  video: { a: 'a video', noun: 'Video', short: 'video' },
  audio: { a: 'an audio file', noun: 'Audio', short: 'audio' },
  file: { a: 'a file', noun: 'File', short: 'file' },
};

/**
 * An empty image, video, sound or file block's panel (F43): the app's own button to choose a file, never the
 * browser's "Choose File  No file chosen", and a field for a link. It opens under its block, and the blocks after
 * it move down while it is open, so it never covers them.
 *
 * From the keyboard: the panel takes the focus as it opens (Tab inside the editor would indent instead), Tab moves
 * between its controls and stays among them (the panel is drawn at the end of the page, so leaving it would land at
 * the top), and Escape closes it and gives the editor the focus back (BlockNote's FilePanelController).
 * Once the block has its file the caret goes on past it and the editor has the focus again.
 */
export function DocumentFilePanel({ blockId, reserveRoom = true }: FilePanelProps & { reserveRoom?: boolean }) {
  // A fresh panel for each block, so a half-typed link or an error never carries over to another one.
  return <Panel key={blockId} blockId={blockId} reserveRoom={reserveRoom} />;
}

function Panel({ blockId, reserveRoom }: { blockId: string; reserveRoom: boolean }) {
  const editor = useBlockNoteEditor() as unknown as DocumentEditor;
  const page = useContext(DatabaseBlockContext);
  const detach = useMutation(api.filesAccess.detach);
  const block = editor.getBlock(blockId);
  const present = block !== undefined;
  const canUpload = editor.uploadFile !== undefined;
  const [tab, setTab] = useState<'upload' | 'link'>(canUpload ? 'upload' : 'link');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [link, setLink] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (typeof ResizeObserver === 'undefined') return;
    // A ResizeObserver reports the size it starts with too, so this also measures the panel once it opens.
    const watch = new ResizeObserver(() => setHeight(el.getBoundingClientRect().height));
    watch.observe(el);
    return () => watch.disconnect();
    // The box first exists once the block does.
  }, [present]);

  useEffect(() => {
    stops(box.current)[0]?.focus({ preventScroll: true });
  }, [present]);

  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  /** Tab past the last control comes back to the first, and Shift+Tab past the first goes to the last. */
  const keepFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const all = stops(box.current);
    const edge = event.shiftKey ? all[0] : all[all.length - 1];
    if (!all.length || document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? all[all.length - 1] : all[0]).focus();
  };

  if (!block) return null;
  const kind = KIND[block.type] ?? KIND.file;
  const accept = editor.schema.blockSpecs[block.type]?.implementation.meta?.fileBlockAccept?.join(',') || undefined;

  const upload = async (file: File) => {
    if (busy || !editor.uploadFile) return;
    const problem = fileProblem(file, accept, kind.a);
    if (problem) {
      setFailed(problem);
      return;
    }
    const pending = choices.get(editor) ?? new Map<string, symbol>();
    choices.set(editor, pending);
    const choice = Symbol();
    pending.set(blockId, choice);
    setBusy(true);
    setFailed('');
    try {
      // The panel shows progress. Passing the block id also replaces its button with a
      // permanent loader in BlockNote, so a retry would try to remove the same button twice.
      const uploaded = await editor.uploadFile(file);
      if (pending.get(blockId) !== choice) {
        // An upload is attached before the editor receives it. Release the unused file.
        const storageId = typeof uploaded === 'string' && fileId(uploaded);
        if (page && storageId) await detach({ docId: page.docId, storageId });
        return;
      }
      const current = editor.getBlock(blockId);
      if (!current || current.type !== block.type) return;
      if ('url' in current.props && 'url' in block.props && current.props.url !== block.props.url) return;
      const update = typeof uploaded === 'string' ? { props: { name: file.name, url: uploaded } } : uploaded;
      editor.updateBlock(blockId, update as BlockUpdate);
      // Only while the panel is still open: once the person has moved on (which closes it) the caret stays theirs.
      if (open.current) caretAfter(editor, blockId);
    } catch (error) {
      if (pending.get(blockId) === choice) setFailed(uploadError(error));
    } finally {
      if (pending.get(blockId) === choice) pending.delete(blockId);
      setBusy(false);
    }
  };

  const embed = (event: FormEvent) => {
    event.preventDefault();
    const url = link.trim();
    if (busy || !url || !editor.getBlock(blockId)) return;
    if (!webLink(url)) {
      setFailed('Enter a full web address, such as https://example.com/photo.png.');
      return;
    }
    choices.get(editor)?.delete(blockId);
    editor.updateBlock(blockId, { props: { name: filenameFromURL(url), url } } as BlockUpdate);
    caretAfter(editor, blockId);
  };

  return (
    <div
      ref={box}
      onKeyDown={keepFocus}
      data-slot="file-panel"
      className="flex w-80 max-w-full flex-col gap-3 rounded-lg bg-popover p-3 text-popover-foreground shadow-float"
    >
      {reserveRoom && <style>{roomBelow(blockId, height)}</style>}
      {canUpload && (
        <SegmentedControl
          block
          value={tab}
          onValueChange={(value) => {
            setTab(value);
            setFailed('');
          }}
          items={[
            { value: 'upload', label: 'Upload' },
            { value: 'link', label: 'Link' },
          ]}
          aria-label={`Add ${kind.a}`}
        />
      )}
      {tab === 'upload' ? (
        <>
          <Button variant="secondary" aria-disabled={busy} aria-busy={busy} onClick={() => !busy && picker.current?.click()}>
            {busy ? <WorkingIcon label="Uploading" className="size-3.5" /> : <Upload aria-hidden />}
            Choose {kind.short}
          </Button>
          <Input
            ref={picker}
            type="file"
            accept={accept}
            className="hidden"
            tabIndex={-1}
            aria-label={`Upload ${kind.a}`}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void upload(file);
            }}
          />
        </>
      ) : (
        <form className="flex gap-2" onSubmit={embed} noValidate>
          <Input
            type="url"
            inputMode="url"
            value={link}
            onChange={(event) => {
              setLink(event.target.value);
              setFailed('');
            }}
            placeholder="https://"
            aria-label={`${kind.noun} link`}
            className="min-w-0 flex-1"
          />
          <Button type="submit" variant="primary" disabled={busy || !link.trim()}>
            Add
          </Button>
        </form>
      )}
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {failed}
        </p>
      )}
    </div>
  );
}

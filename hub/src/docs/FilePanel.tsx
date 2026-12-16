import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { filenameFromURL } from '@blocknote/core';
import { useBlockNoteEditor, type FilePanelProps } from '@blocknote/react';
import { Loader2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import { errorText } from '@/lib/errors';
import type { DocumentEditor } from './databaseBlock';
import { roomBelow, WEB_LINK } from './filePanelRoom';

type BlockUpdate = Parameters<DocumentEditor['updateBlock']>[1];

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
 */
export function DocumentFilePanel({ blockId, reserveRoom = true }: FilePanelProps & { reserveRoom?: boolean }) {
  // A fresh panel for each block, so a half-typed link or an error never carries over to another one.
  return <Panel key={blockId} blockId={blockId} reserveRoom={reserveRoom} />;
}

function Panel({ blockId, reserveRoom }: { blockId: string; reserveRoom: boolean }) {
  const editor = useBlockNoteEditor() as unknown as DocumentEditor;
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

  if (!block) return null;
  const kind = KIND[block.type] ?? KIND.file;
  const accept = editor.schema.blockSpecs[block.type]?.implementation.meta?.fileBlockAccept?.join(',') || undefined;

  const upload = async (file: File) => {
    if (!editor.uploadFile) return;
    setBusy(true);
    setFailed('');
    try {
      const uploaded = await editor.uploadFile(file, blockId);
      if (!editor.getBlock(blockId)) return;
      const update = typeof uploaded === 'string' ? { props: { name: file.name, url: uploaded } } : uploaded;
      editor.updateBlock(blockId, update as BlockUpdate);
    } catch (error) {
      setFailed(errorText(error) || 'Could not upload. Try again');
    } finally {
      setBusy(false);
    }
  };

  const embed = (event: FormEvent) => {
    event.preventDefault();
    const url = link.trim();
    if (!url || !editor.getBlock(blockId)) return;
    if (!WEB_LINK.test(url)) {
      setFailed('Paste a link that starts with https:// or http://');
      return;
    }
    editor.updateBlock(blockId, { props: { name: filenameFromURL(url), url } } as BlockUpdate);
  };

  return (
    <div
      ref={box}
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
          <Button variant="secondary" disabled={busy} aria-busy={busy} onClick={() => picker.current?.click()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Upload aria-hidden />}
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
          <Button type="submit" variant="primary" disabled={!link.trim()}>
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

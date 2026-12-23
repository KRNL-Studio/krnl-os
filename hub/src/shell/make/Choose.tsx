import { useState, type DragEvent, type ReactNode } from 'react';
import { Upload } from 'lucide-react';
import { Input } from '@/components/ui/input';

/** A place for one file: press it to choose, or drop one on it. It says what went wrong in its own place. */
export function Choose({ accept, children, onFile }: { accept: string; children: ReactNode; onFile: (file: File) => Promise<void> }) {
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState('');
  const take = async (file?: File) => {
    setOver(false);
    if (!file || busy) return;
    setBusy(true);
    setWrong('');
    await onFile(file).catch((e: unknown) => setWrong(e instanceof Error ? e.message : 'This file could not be opened'));
    setBusy(false);
  };
  const drag = (on: boolean) => (e: DragEvent) => {
    e.preventDefault();
    setOver(on);
  };
  return (
    <>
      <label
        className="make-drop"
        data-over={over || undefined}
        aria-busy={busy}
        onDragOver={drag(true)}
        onDragLeave={drag(false)}
        onDrop={(e) => {
          e.preventDefault();
          void take(e.dataTransfer.files[0]);
        }}
      >
        <Input
          type="file"
          accept={accept}
          className="sr-only size-px"
          onChange={(e) => {
            void take(e.target.files?.[0]);
            // The same file can be chosen again.
            e.target.value = '';
          }}
        />
        <Upload aria-hidden />
        <span>{children}</span>
      </label>
      <p role="alert" className="make-wrong" hidden={!wrong}>
        {wrong}
      </p>
    </>
  );
}

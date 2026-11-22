import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { isDirectSyncAddress, type SyncReply, type SyncRequest } from './controls';
import { CopyText } from './SyncFlow';

type Props = {
  address: string;
  busy: boolean;
  run: (request: SyncRequest, apply: (reply: SyncReply) => void) => Promise<void>;
};

export function DirectDeviceConnection({ address, busy, run }: Props) {
  const id = useId();
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);

  const connect = () => {
    setSaved(false);
    let otherAddress: unknown;
    try {
      otherAddress = JSON.parse(text);
    } catch {
      setInvalid(true);
      return;
    }
    if (!isDirectSyncAddress(otherAddress)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    void run({ action: 'peer', address: otherAddress }, () => {
      setText('');
      setSaved(true);
    });
  };

  return (
    <Collapsible className="space-y-4 border-t border-border pt-4">
      <CollapsibleTrigger render={<Button variant="outline" />}>Connect devices directly</CollapsibleTrigger>
      <CollapsibleContent className="space-y-4">
        <p className="text-muted-foreground">
          After both devices join, add each device’s address in Device sync on the other one.
          If either device restarts, copy its current address and add it again.
        </p>
        <CopyText key={address} label="This device’s address" text={address} />
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && text.trim()) connect();
        }}>
          <Label htmlFor={id}>Other device’s address</Label>
          <Textarea
            id={id}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setInvalid(false);
              setSaved(false);
            }}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${id}-error` : undefined}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            rows={2}
            className="field-sizing-fixed font-mono"
          />
          {invalid && (
            <p id={`${id}-error`} role="alert" className="text-destructive">
              Copy the full address from Device sync on the other device and paste it again.
            </p>
          )}
          <Button type="submit" variant="outline" disabled={busy || !text.trim()}>Add device address</Button>
          {saved && <p role="status" className="text-sm text-muted-foreground">Device address saved.</p>}
        </form>
      </CollapsibleContent>
    </Collapsible>
  );
}

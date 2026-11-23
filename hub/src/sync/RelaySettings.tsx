import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SYNC_ERRORS, type SyncReply, type SyncRequest } from './controls';

type Props = {
  relayUrl: string | null;
  busy: boolean;
  invalid: boolean;
  clearError: () => void;
  run: (request: SyncRequest, apply: (reply: SyncReply) => void) => Promise<void>;
};

export function RelaySettings({ relayUrl, busy, invalid, clearError, run }: Props) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? relayUrl ?? '';
  const next = value.trim() || null;
  const canSave = !busy && next !== relayUrl;
  const description = invalid ? `${id}-error` : !next ? `${id}-default` : undefined;

  return (
    <Collapsible className="space-y-4 border-t border-border pt-4">
      <CollapsibleTrigger render={<Button variant="outline" />}>Relay settings</CollapsibleTrigger>
      <CollapsibleContent>
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          if (canSave) void run({ action: 'set_relay', relayUrl: next }, () => setDraft(null));
        }}>
          <Label htmlFor={id}>Preferred relay on this device</Label>
          <Input
            id={id}
            type="text"
            inputMode="url"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy}
            value={value}
            aria-invalid={invalid || undefined}
            aria-describedby={description}
            onChange={(event) => {
              setDraft(event.target.value);
              if (invalid) clearError();
            }}
          />
          {!next && <p id={`${id}-default`} className="text-muted-foreground">Uses the default relays.</p>}
          {invalid && <p id={`${id}-error`} role="alert" className="text-destructive">{SYNC_ERRORS.invalid_relay_url}</p>}
          <Button type="submit" variant="outline" disabled={!canSave}>Save relay</Button>
        </form>
      </CollapsibleContent>
    </Collapsible>
  );
}

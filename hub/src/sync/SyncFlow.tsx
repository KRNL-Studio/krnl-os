import { useEffect, useId, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { composing } from '@/lib/keys';
import { FIELD_LABELS, STEPS, type Field, type Step, type StepName } from './flows';
import { syncArtifact, type SyncReply, type SyncRequest } from './controls';
import { ImportRepairPicker } from './ImportRepairPicker';

type Props = {
  step: Step;
  workspaceId: string;
  busy: boolean;
  change: (step: Step | null) => void;
  run: (request: SyncRequest, apply?: (reply: SyncReply) => void) => Promise<void>;
};

export function CopyText({ label, text, showAll = false }: { label: string; text: string; showAll?: boolean }) {
  const id = useId();
  const [message, setMessage] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setMessage('Copied.');
    } catch {
      setMessage('Select and copy the text by hand.');
    }
  };
  return (
    <div className="space-y-2">
      {showAll ? (
        <>
          <p className="font-medium">{label}</p>
          <p className="rounded-lg border border-input p-2.5 font-mono wrap-break-word select-text">{text}</p>
        </>
      ) : (
        <>
          <Label htmlFor={id}>{label}</Label>
          <Textarea
            id={id}
            readOnly
            rows={2}
            className="field-sizing-fixed resize-none font-mono"
            value={text}
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
          />
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="button" variant="outline" onClick={() => void copy()}>
          <Copy aria-hidden /> Copy {label.toLowerCase()}
        </Button>
        <span role="status" className="text-sm text-muted-foreground">{message}</span>
      </div>
    </div>
  );
}

function FlowField({ field, label, value, change }: { field: Field; label: string; value: string; change: (value: string) => void }) {
  const id = useId();
  const props = {
    id,
    value,
    autoComplete: 'off',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(e.target.value),
  };
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {field === 'deviceName' || field === 'personName' ? (
        <Input {...props} onKeyDown={(e) => {
          if (e.key === 'Enter' && composing(e)) e.preventDefault();
        }} />
      ) : (
        <Textarea {...props} rows={2} spellCheck={false} autoCapitalize="none" autoCorrect="off" className="field-sizing-fixed font-mono" />
      )}
    </div>
  );
}

function alternate(step: StepName, field: Field) {
  if (field === 'request') {
    if (step === 'pairChallenge') return 'Pairing request';
    if (step === 'recoveryRequest') return 'Recovery request';
  }
  return FIELD_LABELS[field];
}

export function SyncFlow({ step, workspaceId, busy, change, run }: Props) {
  const [values, setValues] = useState<Partial<Record<Field, string>>>(() => ({
    request: step.signedRequest,
    deviceName: step.deviceName,
  }));
  const [matched, setMatched] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const checkId = useId();
  const guide = STEPS[step.name];
  const form = guide.form;
  const other = guide.alternative;
  const approval = step.name === 'pairApprove';
  const inviteRequest = step.name === 'inviteWelcome' ? step.signedRequest : undefined;
  const pairStart = workspaceId ? 'pairOffer' : 'pairStart';
  const restartPair = step.name.startsWith('pair') && step.name !== pairStart;

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  if (step.name === 'repairImport') {
    return (
      <div className="space-y-4 border-t border-border pt-4">
        <div className="space-y-1">
          <h3 ref={heading} tabIndex={-1} className="text-md font-semibold">{guide.title}</h3>
          <p className="text-muted-foreground">{guide.instruction}</p>
          <p className="text-muted-foreground">The file stays on this device.</p>
          <p className="text-muted-foreground">You can keep using this profile locally. A later export cannot verify this profile’s original import.</p>
        </div>
        <ImportRepairPicker
          workspaceId={workspaceId}
          busy={busy}
          run={run}
          onVerified={() => change({ name: 'create', deviceName: step.deviceName, importVerified: true })}
          onCancel={() => change(null)}
        />
      </div>
    );
  }

  if (step.words) {
    return (
      <div className="space-y-4 border-t border-border pt-4">
        <div className="space-y-1">
          <h3 ref={heading} tabIndex={-1} className="text-md font-semibold">Save your recovery words</h3>
          <p className="text-muted-foreground">{STEPS.saveWords.instruction}</p>
        </div>
        <CopyText label="Recovery words" text={step.words} showAll />
        <Button disabled={busy} onClick={() => void run({ action: 'acknowledge_words' }, () => {
          change(step.name === 'saveWords' ? null : { ...step, words: undefined });
        })}>
          I’ve saved my recovery words
        </Button>
      </div>
    );
  }

  const ready = !busy && (!approval || matched) && form?.fields.every((field) => values[field]?.trim());
  return (
    <div className="space-y-4 border-t border-border pt-4">
      <div className="space-y-1">
        <h3 ref={heading} tabIndex={-1} className="text-md font-semibold">{guide.title}</h3>
        <p className="text-muted-foreground">{guide.instruction}</p>
        {step.importVerified && <p role="status">Original export verified. Your local edits are unchanged.</p>}
      </div>
      {step.output && <CopyText label={step.output.label} text={step.output.text} />}
      {step.code && (
        <div>
          <p className="text-sm text-muted-foreground">Comparison code</p>
          <p className="font-mono text-2xl font-semibold break-all">{step.code}</p>
        </div>
      )}
      {form && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            const filled = Object.fromEntries(form.fields.map((field) => [field, values[field]?.trim()]));
            const request = form.request(filled as Record<Field, string>, workspaceId, step.code ?? '');
            // Keep the exact signed request even if the response is lost or Settings closes mid-call.
            const signedRequest = step.name === 'inviteRequest' ? filled.request : undefined;
            if (signedRequest) change({ ...step, signedRequest });
            void run(request, (reply) => {
              const next = form.advance?.(reply);
              change(next ? { ...next, signedRequest } : null);
            });
          }}
        >
          {form.fields.map((field) => (
            <FlowField key={field} field={field} label={alternate(step.name, field)} value={values[field] ?? ''}
              change={(value) => setValues((previous) => ({ ...previous, [field]: value }))}
            />
          ))}
          {approval && (
            <div className="flex min-h-6 items-center gap-2">
              <Checkbox id={checkId} checked={matched} onCheckedChange={setMatched} />
              <Label htmlFor={checkId}>The codes match on both devices</Label>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={!ready}>{form.submit}</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => change(restartPair ? { name: pairStart } : null)}>
              {restartPair ? 'Start pairing again' : 'Cancel'}
            </Button>
          </div>
        </form>
      )}
      {other && (
        <Button variant="outline" disabled={busy} onClick={() => change({ name: other.step })}>{other.label}</Button>
      )}
      {!form && (
        <div className="flex flex-wrap gap-2">
          {inviteRequest && (
            <Button variant="outline" disabled={busy} onClick={() => {
              void run({ action: 'accept', request: inviteRequest }, (reply) => {
                change({ ...step, output: { label: 'Welcome message', text: syncArtifact(reply, 'welcome') } });
              });
            }}>Get the same welcome message</Button>
          )}
          <Button variant="outline" disabled={busy} onClick={() => change(null)}>Done</Button>
        </div>
      )}
    </div>
  );
}

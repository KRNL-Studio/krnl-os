import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/NativeSelect';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

export const MODELS = [
  { value: 'claude-sonnet-5', label: 'Claude Sonnet 5 (balanced)' },
  { value: 'claude-opus-5-5', label: 'Claude Opus 5.5 (most capable)' },
  { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 (fast)' },
  { value: 'gpt-5', label: 'GPT-5 (OpenAI)' },
];

export function NewCloudAgent({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const create = useMutation(api.cloud.createAgent);
  const keys = useQuery(api.secrets.list, { workspaceId: w.workspace._id });
  const [name, setName] = useState('');
  const [model, setModel] = useState(MODELS[0].value);
  const [instructions, setInstructions] = useState('');
  const provider = model.startsWith('gpt') ? 'openai' : 'anthropic';
  const hasKey = keys?.some((k) => k.provider === provider);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await create({ workspaceId: w.workspace._id, name, model, instructions: instructions || undefined });
              toast.success(`${name} is ready. Mention it in chat or assign it an issue.`);
              onClose();
            } catch (err) {
              toast.error(errorText(err));
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New cloud agent</DialogTitle>
            <DialogDescription>An agent that runs on the server, no device needed. It answers when mentioned or assigned, and can file issues, update them and write docs.</DialogDescription>
          </DialogHeader>
          <div className="my-5 space-y-4">
            <div className="space-y-2">
              <Label htmlFor="agent-name">Name</Label>
              <Input id="agent-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Scout, Editor, PM" autoFocus />
            </div>
            <div className="space-y-2">
              <Label htmlFor="agent-model">Model</Label>
              <NativeSelect id="agent-model" className="w-full" value={model} onChange={setModel} options={MODELS} />
              {keys && !hasKey && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  No {provider === 'openai' ? 'OpenAI' : 'Anthropic'} key yet.{' '}
                  {isAdmin(w) ? <Link className="underline" to={`/w/${w.workspace._id}/settings/agents`}>Add one in Settings</Link> : 'Ask an admin to add one'} before it can answer.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="agent-instructions">Standing instructions (optional)</Label>
              <Textarea id="agent-instructions" rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. You edit scripts for short explainer videos. Keep sentences short and concrete." />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!name.trim()}>Create agent</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

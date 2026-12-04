import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { ImportCard } from '@/export/ImportCard';

export function Welcome() {
  const me = useQuery(api.users.me);
  const create = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const pending = takePendingCode();
    if (pending) navigate(`/join/${pending}`, { replace: true });
  }, [navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const id = await create({ name });
      navigate(`/w/${id}/inbox`, { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <AuthFrame className="max-w-md text-center">
      <div>
        <AuthHeading title={`Welcome${me ? `, ${me.name.split(' ')[0]}` : ''}`}>
          A workspace is your team's room. Projects are rooms inside it. You can invite people and agents to either.
        </AuthHeading>
        <form onSubmit={submit} className="mt-7 space-y-2.5 text-left">
          <Label htmlFor="ws-name">Name your workspace</Label>
          <Input
            id="ws-name"
            placeholder="e.g. KRNL Studio"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            aria-invalid={!!error}
          />
          {error && (
            <p role="alert" className="text-base text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="!mt-4 h-9 w-full" disabled={!name.trim() || busy}>
            {busy ? 'Creating…' : 'Create workspace'}
          </Button>
        </form>
        <div className="my-6 flex items-center gap-3 text-xs text-muted-foreground">
          <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
        </div>
        <Button variant="outline" className="h-9 w-full" render={<Link to="/join" />}>
          I have a room code
        </Button>
        <details className="mt-6 text-left">
          <summary className="cursor-pointer text-base text-muted-foreground">Import a workspace export</summary>
          <p className="mt-2 mb-3 text-base text-muted-foreground">
            Bring in a workspace from the ZIP that Settings › Export workspace made.
          </p>
          <ImportCard onWelcome />
        </details>
        {/* In a paragraph, so the phone's tap-target rule for links (mobile.css) keeps it centred. */}
        <p className="mt-6 text-center">
          <Link to="/connections" className="text-base text-muted-foreground underline underline-offset-4">
            MCP connections
          </Link>
        </p>
      </div>
    </AuthFrame>
  );
}

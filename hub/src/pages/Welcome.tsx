import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { Logo } from '@/shell/Logo';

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
    <main className="flex min-h-dvh items-center justify-center px-4">
      <div className="w-full max-w-md">
        <Logo className="mb-8 size-10" />
        <h1 className="text-2xl font-semibold tracking-tight">Welcome{me ? `, ${me.name.split(' ')[0]}` : ''}</h1>
        <p className="mt-2 text-muted-foreground">
          A workspace is your team's room. Projects are rooms inside it. You can invite people and agents to either.
        </p>
        <form onSubmit={submit} className="mt-8 space-y-3">
          <Label htmlFor="ws-name">Name your workspace</Label>
          <Input
            id="ws-name"
            placeholder="e.g. KRNL Studio"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            aria-invalid={!!error}
          />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={!name.trim() || busy}>
            {busy ? 'Creating…' : 'Create workspace'}
          </Button>
        </form>
        <div className="my-8 flex items-center gap-3 text-xs uppercase tracking-wide text-muted-foreground">
          <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
        </div>
        <Button variant="outline" className="w-full" render={<Link to="/join" />}>
          I have a room code
        </Button>
      </div>
    </main>
  );
}

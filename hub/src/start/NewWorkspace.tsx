import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { welcomeHold } from '@/export/welcomeHold';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { shapeFor } from '@/print/app/initial';
import { Front, FrontTitle } from '@/shell/Front';
import { BigField } from './fields';
import { CodeLink, Imported, ImportLink, ServerLink } from './OtherWays';
import './start.css';

/** Another workspace, for someone who has one. The first is made by first run. */
export function NewWorkspace() {
  const create = useMutation(api.workspaces.create);
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  const last = mine?.find((w) => w._id === me?.lastWorkspaceId) ?? mine?.[0];
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const imported = useSyncExternalStore(welcomeHold.subscribe, welcomeHold.report);
  useEffect(() => {
    const code = takePendingCode();
    if (code) navigate(`/join/${code}`, { replace: true });
  }, [navigate]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      navigate(`/w/${await create({ name })}/today`, { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (imported) return <Imported report={imported} />;
  return (
    <Front kind="ask" shape={shapeFor(name)}>
      <FrontTitle stop="">
        <label htmlFor="ws-name">Name your workspace</label>
      </FrontTitle>
      <form onSubmit={submit}>
        <BigField
          id="ws-name"
          placeholder="Your team"
          autoComplete="organization"
          maxLength={60}
          value={name}
          onChange={(text) => {
            setName(text);
            setError(undefined);
          }}
          aria-invalid={!!error}
          aria-describedby="ws-name-error"
        />
        <p id="ws-name-error" role="alert" className="front-error">
          {error}
        </p>
        <div className="front-acts" data-toast-clear>
          <Button type="submit" disabled={!name.trim() || busy}>
            {busy ? 'Creating…' : 'Create workspace'}
          </Button>
        </div>
      </form>
      <div className="front-more">
        {last && <Link to={`/w/${last._id}/today`}>Back to {last.name}</Link>}
        <ServerLink />
        <ImportLink />
        <CodeLink />
      </div>
    </Front>
  );
}

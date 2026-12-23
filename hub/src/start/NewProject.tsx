import { useEffect, useState, type FormEvent } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { projectKey } from '../../shared/projectKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useEscapeGoesBack, useGoBack } from '@/lib/back';
import { errorText } from '@/lib/errors';
import { prefetchProject } from '@/lib/prefetch';
import { cleanKey } from '@/shell/ColourPicker';
import { Front, FrontTitle } from '@/shell/Front';
import { useLocality } from '@/shell/locality';
import { NotFound } from '@/shell/NotFound';
import { freshColour } from '@/shell/projectColour';
import { useWorkspace } from '@/shell/workspace';
import { ProjectFields, useNamedScene } from './fields';
import './start.css';

/** Guests are in the projects they were let in to, and make none. */
export function NewProject() {
  const { me, workspace } = useWorkspace();
  if (me.role !== 'guest') return <Form />;
  return (
    <NotFound
      line="Only members of this workspace can make a project"
      back={{ label: 'Go to Projects', href: `/w/${workspace._id}/projects` }}
    />
  );
}

function Form() {
  const { workspace, projects } = useWorkspace();
  const local = useLocality() === 'local';
  const create = useMutation(api.projects.create);
  const update = useMutation(api.projects.update);
  const navigate = useNavigate();
  const back = useGoBack();
  const [name, setName] = useState('');
  const [colour, setColour] = useState(() => freshColour(projects.map((p) => p.project.color)));
  // Until someone types one, it follows the name.
  const [typedKey, setTypedKey] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const named = name.trim();
  const key = typedKey ?? (named && projectKey(named));
  useEscapeGoesBack(back, !busy);
  useEffect(prefetchProject, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!named || !key || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const projectId = await create({ workspaceId: workspace._id, name: named, color: colour });
      // The core makes a free key from the name. One typed here is set by the only call that changes a key.
      if (typedKey)
        await update({ projectId, key }).catch((err) => toast.error(`The key was not changed. ${errorText(err)}`));
      navigate(`/w/${workspace._id}/p/${projectId}`, { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Front kind="ask" inside {...useNamedScene(name, colour)}>
      <FrontTitle stop="">
        <label htmlFor="project-name">New project</label>
      </FrontTitle>
      <form onSubmit={(e) => void submit(e)}>
        <ProjectFields
          id="project-name"
          placeholder="Name it"
          name={name}
          colour={colour}
          onName={(text) => {
            setName(text);
            setError(undefined);
          }}
          onColour={setColour}
          aria-invalid={!!error}
          aria-describedby="project-error"
        />
        <p className="front-key">
          <label htmlFor="project-key">Issue key</label>
          <Input
            id="project-key"
            value={key}
            maxLength={5}
            autoCapitalize="characters"
            autoComplete="off"
            onChange={(e) => setTypedKey(cleanKey(e.target.value))}
          />
        </p>
        <p className="front-who">
          {local
            ? 'Only you can see this project.'
            : `Everyone in ${workspace.name} can see this project. Guests cannot, until you share it.`}
        </p>
        <p id="project-error" role="alert" className="front-error">
          {error}
        </p>
        <div className="front-acts" data-toast-clear>
          <Button type="submit" disabled={!named || !key || busy}>
            Make it
          </Button>
          <Button variant="secondary" onClick={back}>
            Cancel
          </Button>
        </div>
      </form>
    </Front>
  );
}

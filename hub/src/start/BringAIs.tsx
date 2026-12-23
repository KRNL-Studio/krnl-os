import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { Recipe } from '@/agents/ClientRecipe';
import { fromCloud } from '@/agents/connections';
import { homeAddress, isLoopbackOrigin } from '@/agents/setupCommand';
import { useCloudAis } from '@/spaces/ais';
import { Button } from '@/components/ui/button';
import { FrontTitle } from '@/shell/Front';
import { lampsFor } from '@/world/lamps';
import { gather } from '@/world/stage';
import { useScene } from '@/world/useScene';
import { aisOf, ANOTHER, type Ai } from './ais';

const PAGE = { paginationOpts: { numItems: 50, cursor: null } };

/** The AIs a person can bring, and the one thing to do for each. A row says "Here" once that AI has really signed in. */
export function BringAIs({
  workspaceId,
  cloud = false,
  busy,
  done,
}: {
  workspaceId: Id<'workspaces'> | undefined;
  /** The workspace is on KRNL Cloud. */
  cloud?: boolean;
  busy?: boolean;
  done: () => void;
}) {
  const [{ api: home }] = useState(homeAddress);
  const near = isLoopbackOrigin(home);
  const { ais: everywhere } = useCloudAis(cloud, true);
  const address = everywhere ? new URL(everywhere.address).origin : home;
  const kept = useQuery(api.mcpOAuth.list, PAGE)?.page;
  const connections = useMemo(
    () => (!kept || everywhere === undefined ? undefined : everywhere && workspaceId ? [...fromCloud(everywhere, workspaceId), ...kept] : kept),
    [kept, everywhere, workspaceId],
  );
  const ais = useMemo(() => aisOf(connections ?? [], workspaceId, near), [connections, workspaceId, near]);
  const here = useMemo(() => ais.filter((ai) => ai.here), [ais]);
  const [open, setOpen] = useState<string | null>(null);
  useArrivals(connections && here, (ai) => {
    toast.success(`${ai.name} is here.`);
    gather();
    setOpen(null);
  });
  useScene({ lamps: useMemo(() => lampsFor(here), [here]) });
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return (
    <>
      <FrontTitle ref={title} tabIndex={-1} className="outline-none">
        Bring your AIs
      </FrontTitle>
      <p>They all read and write in the same place.</p>
      <ul className="front-ais">
        {ais.map((ai) => (
          <li key={ai.id} data-here={ai.here || undefined}>
            {ai.here ? (
              <div className="front-ai">
                <b>{ai.name}</b>
                <span>Here</span>
              </div>
            ) : (
              <Button
                variant="ghost"
                className="front-ai"
                aria-expanded={open === ai.id}
                onClick={() => setOpen(open === ai.id ? null : ai.id)}
              >
                <b>{ai.name}</b>
                <span>{ai.id === ANOTHER ? 'Any AI that speaks MCP' : 'Connect'}</span>
              </Button>
            )}
            {open === ai.id && ai.client && (
              <div className="front-how">
                <Recipe client={ai.client} api={address} />
                <small role="status">Waiting for {ai.id === ANOTHER ? 'it' : ai.name} to say hello</small>
              </div>
            )}
          </li>
        ))}
      </ul>
      {near && open !== ANOTHER && (
        <small>
          claude.ai, ChatGPT and Claude Desktop cannot reach a workspace on this computer. Use one on KRNL Cloud for
          those.
        </small>
      )}
      <div className="front-acts" data-toast-clear>
        <Button variant={here.length ? 'primary' : 'secondary'} disabled={busy} onClick={done}>
          {here.length ? 'Open KRNL OS' : 'Do this later'}
        </Button>
      </div>
    </>
  );
}

/** Calls `arrived` for each AI that connects while the page is open, and not for those that were there before. */
function useArrivals(here: Ai[] | undefined, arrived: (ai: Ai) => void) {
  const known = useRef<Set<string>>(undefined);
  const tell = useRef(arrived);
  useEffect(() => {
    tell.current = arrived;
  });
  useEffect(() => {
    if (!here) return;
    for (const ai of here) if (known.current && !known.current.has(ai.id)) tell.current(ai);
    known.current = new Set(here.map((ai) => ai.id));
  }, [here]);
}

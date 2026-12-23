import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Import } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { api, type Doc } from '../../shared/api';
import { useMyAi } from '@/agents/useMyAi';
import { Button } from '@/components/ui/button';
import { toastError } from '@/lib/errors';
import { NewIssueDialog } from '@/lib/lazyPages';
import { Arriving } from '@/shell/Arriving';
import { AisGlyph, DocsGlyph, IssuesGlyph } from '@/shell/glyphs';
import { isAdmin, useCan, useWorkspace } from '@/shell/workspace';
import { Bring } from '@/start/Bring';
import { usePlanAsk } from '@/start/usePlanAsk';
import { listWays, waysOf } from '@/start/ways';

/** A project with nothing in it yet: the ways to start, each as a row. */
export function Blank({ project, root }: { project: Doc<'projects'>; root: string }) {
  const w = useWorkspace();
  const ai = useMyAi();
  const navigate = useNavigate();
  const createDoc = useMutation(api.docs.create);
  const mayWrite = useCan('docs', 'edit', project._id);
  const ways = waysOf({ pages: mayWrite, chats: false, issues: isAdmin(w) });
  const [adding, setAdding] = useState(false);
  const [early, setEarly] = useState('');
  const { words, asked, ask } = usePlanAsk(project.name, ai ?? '');
  const write = () =>
    createDoc({ workspaceId: w.workspace._id, projectId: project._id }).then(
      (id) => void navigate(`${root}/docs/${id}?new=1`),
      toastError,
    );
  const row = <Button variant="ghost" className="blank-row" />;
  return (
    <section className="blank" aria-labelledby="blank">
      <h2 id="blank">Nothing here yet.</h2>
      <ul>
        <li>
          {ai ? (
            <Button variant="ghost" className="blank-row" onClick={ask}>
              <AisGlyph />
              <b>Ask {ai} to plan it</b>
              <span role="status">{asked ?? 'It writes the issues, you change them'}</span>
            </Button>
          ) : (
            <Button variant="ghost" className="blank-row" render={<Link to={`/w/${w.workspace._id}/agents?connect`} />}>
              <AisGlyph />
              <b>Bring your AIs</b>
              <span>One of them can plan it with you</span>
            </Button>
          )}
          {asked && <p className="plan-words">{words}</p>}
        </li>
        <li>
          <Button variant="ghost" className="blank-row" onClick={() => setAdding(true)}>
            <IssuesGlyph />
            <b>Add the first issue</b>
            <span>One thing that needs doing</span>
          </Button>
        </li>
        {mayWrite && (
          <li>
            <Button requiresServer variant="ghost" className="blank-row" onClick={() => void write()}>
              <DocsGlyph />
              <b>Write a page</b>
              <span>Notes, a plan, a decision</span>
            </Button>
          </li>
        )}
        {ways.length > 0 && (
          <li>
            <Bring trigger={row} ways={ways} pagesTo={project._id} issuesTo={project._id}>
              <Import aria-hidden />
              <b>Bring in what you have</b>
              <span>{listWays(ways)}</span>
            </Bring>
          </li>
        )}
      </ul>
      <Arriving label="Issue title" value={early} onChange={setEarly}>
        {adding && (
          <NewIssueDialog
            projectId={project._id}
            open
            onOpenChange={(open) => {
              if (open) return;
              setAdding(false);
              setEarly('');
            }}
            defaults={early ? { title: early } : undefined}
          />
        )}
      </Arriving>
    </section>
  );
}

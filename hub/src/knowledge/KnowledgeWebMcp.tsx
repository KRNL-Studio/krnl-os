import { useEffect, useRef, useState } from 'react';
import { useConvex } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import { registerKnowledgeWebMcp } from './webMcp';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

type Proposal = {
  id: string;
  docId: Id<'docs'>;
  title: string;
  before: string;
  markdown: string;
  revision: number;
  baseVersion: number;
};

/** Mount once in the workspace Shell. The tool stages a proposal; only Apply writes. */
export function KnowledgeWebMcp() {
  const workspaceId = useWorkspace().workspace._id;
  return <WorkspaceTools key={workspaceId} workspaceId={workspaceId} />;
}

function WorkspaceTools({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const client = useConvex();
  const navigate = useNavigate();
  // useNavigate gives a new function on every route change. Read it through a ref, so moving between pages (or the
  // open tool itself) does not unregister the tools, fail calls in flight and drop a proposal under review.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  });
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const proposalRef = useRef<Proposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('proposed');
  const dismiss = () => {
    proposalRef.current = null;
    setProposal(null);
    setError('');
  };

  useEffect(() => {
    let active = true;
    const docInWorkspace = async (id: string) => {
      const found = await client.query(api.docs.get, { docId: id as Id<'docs'> });
      if (!active || !found || found.doc.workspaceId !== workspaceId || found.doc.archived)
        throw new Error('Document unavailable');
      return found;
    };
    const stop = registerKnowledgeWebMcp({
      search: (query, cursor) =>
        client.query(api.knowledge.search, {
          workspaceId,
          workspace: true,
          q: query,
          type: 'doc',
          paginationOpts: { numItems: 20, cursor: cursor ?? null },
        }),
      open: async (id) => {
        const { doc } = await docInWorkspace(id);
        const url = `/w/${encodeURIComponent(workspaceId)}/${doc.projectId ? `p/${encodeURIComponent(doc.projectId)}/` : ''}docs/${encodeURIComponent(doc._id)}`;
        navigateRef.current(url);
        return { id: doc._id, title: doc.title, url };
      },
      read: async (id) => {
        await docInWorkspace(id);
        const result = await client.action(api.knowledge.exportPage, { docId: id as Id<'docs'> });
        if (!active || result.doc.workspaceId !== workspaceId) throw new Error('Document unavailable');
        return {
          id: result.doc._id,
          title: result.doc.title,
          markdown: result.markdown,
          revision: result.revision,
          baseVersion: result.baseVersion,
        };
      },
      proposeEdit: async (id, markdown) => {
        if (proposalRef.current) throw new Error('Review the pending proposal first');
        const { doc, canEdit } = await docInWorkspace(id);
        if (!canEdit) throw new Error('Edit access is required');
        const current = await client.action(api.knowledge.exportPage, { docId: doc._id });
        if (!active || current.doc.workspaceId !== workspaceId || proposalRef.current)
          throw new Error('Proposal unavailable');
        const pending = {
          id: crypto.randomUUID(),
          docId: doc._id,
          title: current.doc.title,
          before: current.markdown,
          markdown,
          revision: current.revision,
          baseVersion: current.baseVersion,
        };
        proposalRef.current = pending;
        setProposal(pending);
        setPreview('proposed');
        setError('');
        return {
          proposalId: pending.id,
          documentId: doc._id,
          title: pending.title,
          status: 'awaiting_confirmation',
          revision: pending.revision,
        };
      },
    });
    return () => {
      active = false;
      stop();
      proposalRef.current = null;
    };
  }, [client, workspaceId]);

  return (
    <Dialog
      open={proposal !== null}
      onOpenChange={(open) => {
        if (!open && !busy) dismiss();
      }}
    >
      <DialogContent size="lg" className="flex max-h-[calc(100dvh-2rem)] flex-col">
        <DialogHeader>
          <DialogTitle>Review proposed edit: {proposal?.title}</DialogTitle>
          <DialogDescription>
            Review this Markdown replacement before applying it. If the page changes while you review, KRNL OS asks for a
            new proposal.
          </DialogDescription>
        </DialogHeader>
        {/* One text at a time, the proposal first: two columns of Markdown do not fit a 640 px dialog. */}
        {proposal && (
          <Tabs value={preview} onValueChange={setPreview} className="min-h-0 flex-1 overflow-auto">
            <TabsList variant="line">
              <TabsTrigger value="current">Current (revision {proposal.revision})</TabsTrigger>
              <TabsTrigger value="proposed">Proposed</TabsTrigger>
            </TabsList>
            <TabsContent value="current" className="min-h-0 overflow-auto">
              <pre className="whitespace-pre-wrap break-words py-2 font-sans text-base leading-6">{proposal.before}</pre>
            </TabsContent>
            <TabsContent value="proposed" className="min-h-0 overflow-auto">
              <pre className="whitespace-pre-wrap break-words py-2 font-sans text-base leading-6">{proposal.markdown}</pre>
            </TabsContent>
          </Tabs>
        )}
        {error && (
          <p role="alert" className="text-base text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button disabled={busy} variant="secondary" onClick={dismiss}>
            Discard
          </Button>
          <Button
            disabled={busy || !proposal}
            onClick={async () => {
              const approved = proposalRef.current;
              if (!approved || approved !== proposal) return;
              setBusy(true);
              setError('');
              try {
                await client.action(api.docs.write, {
                  docId: approved.docId,
                  markdown: approved.markdown,
                  mode: 'replace',
                  expectedRevision: approved.revision,
                  baseVersion: approved.baseVersion,
                  reason: 'Human-approved WebMCP proposal',
                });
                if (proposalRef.current === approved) {
                  dismiss();
                  toast.success('Knowledge page updated');
                }
              } catch (failure) {
                if (proposalRef.current === approved) setError(errorText(failure));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Applying…' : 'Apply replacement'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

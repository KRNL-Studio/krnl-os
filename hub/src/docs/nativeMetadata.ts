import { useConvex, useMutation, useQuery } from 'convex/react';
import { makeFunctionReference, type FunctionArgs } from 'convex/server';
import { ConvexError } from 'convex/values';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';

type MetadataArgs = FunctionArgs<typeof api.knowledge.updateMetadata>;
type SharedArgs = MetadataArgs & { baseToken: string };
type SharedResult = { metadataVersion: number; baseToken: string };
type MetadataState = { kind: 'standalone' } | { baseToken: string; waiting: boolean };
type MetadataRequest = { kind: 'legacy'; args: MetadataArgs } | { kind: 'native'; args: SharedArgs };

const metadataState = makeFunctionReference<'query', { docId: Id<'docs'> }, MetadataState>(
  'knowledge:nativeMetadataState',
);
const metadataWrite = makeFunctionReference<'mutation', SharedArgs, SharedResult>('knowledge:nativeMetadataWrite');

function desktopBackend() {
  return typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;
}

export function metadataRequest(
  args: MetadataArgs,
  desktop: boolean,
  state: MetadataState | undefined,
  draftBase?: string,
): MetadataRequest {
  if (!desktop || (state && 'kind' in state)) return { kind: 'legacy', args };
  if (!state || state.waiting) {
    throw new ConvexError({ code: 'unavailable', message: 'The page details are still syncing. Try again shortly.' });
  }
  return { kind: 'native', args: { ...args, baseToken: draftBase ?? state.baseToken } };
}

function useSendMetadata() {
  const legacy = useMutation(api.knowledge.updateMetadata);
  const native = useMutation(metadataWrite);
  return (request: MetadataRequest): Promise<{ metadataVersion: number; baseToken?: string }> =>
    request.kind === 'native' ? native(request.args) : legacy(request.args);
}

/** Keep the signed base in view while a person edits details. */
export function useMetadataEditor(docId: Id<'docs'>, canEdit: boolean) {
  const desktop = desktopBackend();
  const state = useQuery(metadataState, desktop && canEdit ? { docId } : 'skip');
  const send = useSendMetadata();
  return {
    baseToken: state && 'baseToken' in state ? state.baseToken : undefined,
    ready: !desktop || !!(state && ('kind' in state || !state.waiting)),
    save: (args: MetadataArgs, draftBase?: string) => send(metadataRequest(args, desktop, state, draftBase)),
  };
}

/** A one-click review action reads the signed base when invoked. */
export function useMetadataUpdate() {
  const backend = useConvex();
  const send = useSendMetadata();
  return async (args: MetadataArgs) => {
    const desktop = desktopBackend();
    const state = desktop ? await backend.query(metadataState, { docId: args.docId }) : undefined;
    return send(metadataRequest(args, desktop, state));
  };
}

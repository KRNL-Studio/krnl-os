import { createContext, useContext } from 'react';
import type { SpaceKind } from '../../shared/api';
import type { SpaceCount, SpaceState } from '../../shared/spaces';
import type { ConvexReactClient } from '../backend/client';
import type { WorkspaceData } from '@/shell/workspace';

/** One of the person's spaces that is not the open one. */
export type OtherSpace = {
  id: string;
  name: string;
  kind: SpaceKind;
  role: WorkspaceData['me']['role'];
  state: Exclude<SpaceState, 'gone'>;
  /** What waited there as it went to sleep. */
  count: SpaceCount | null;
  client: ConvexReactClient;
  /** Its own address, when it is on another server than the open one. */
  address?: string;
  /** The space itself, once it has answered. */
  data?: WorkspaceData;
  counts?: { unreadOther: number; waiting: number };
};

export type Spaces = {
  /** Personal first, then teams, then what is shared with the person. */
  others: readonly OtherSpace[];
  /** What the open one is, once the server has said. */
  kind?: SpaceKind;
  /** Ask more often until the function it returns is called. */
  closely: () => () => void;
};

export const SpacesContext = createContext<Spaces>({ others: [], closely: () => () => {} });
/** The person's other spaces. */
export const useSpaces = () => useContext(SpacesContext);

/** The other space that this part of the page is about. */
export const SpaceContext = createContext<OtherSpace | null>(null);
export const useOtherSpace = () => useContext(SpaceContext);
/** It is on another server, where only what is in the person's Inbox can be read and answered. */
export const useAway = () => useContext(SpaceContext)?.address !== undefined;

/** Its address, or a page of it. Until the space has answered only the address itself is known. */
export const linkTo = ({ address = '', data, id }: OtherSpace, page = 'today') =>
  address && !data ? address + '/' : `${address}/w/${data?.workspace._id ?? id}/${page}`;

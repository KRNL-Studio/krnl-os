// Types for provision-standin.mjs, so the tests that use it are checked.
export const TYP: string;
export const PROVISION_PATH: string;

export type Identity = { id: string; sub: string; email: string; name: string; jti?: string };
export type Call = {
  path: string;
  method: string;
  command?: string;
  args?: Record<string, any>;
  /** On a product token's route: the highest role the request may use, and who it acts for. */
  maxRole?: string;
  actor?: { id: string; name: string };
  authorization: string | null;
  /** Who the assertion named, once it had passed every check. Null when it was refused. */
  identity: Identity | null;
  status: number;
};
export type StandinProduct = {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  /** The zone it publishes in: the one enable sent, as what changed? spells it, or UTC when it sent none or one that
   *  names no zone. Products made by hand in a test may leave it out. */
  timezone?: string;
  createdAt: number;
  archived?: boolean;
  krnlProject?: { id: string; name: string; url: string };
};
export type StandinToken = {
  id: string;
  workspaceId: string;
  productId: string;
  token: string;
  name?: string;
  krnlProject?: string;
  enableId?: string;
  revokedAt: number | null;
};
export type StandinWorkspace = { id: string; name: string; owners: Set<string> };

export type Standin = {
  origin: string;
  audience: string;
  enabled: boolean;
  secrets: string[];
  calls: Call[];
  /** Return a Response (or 'drop' to fail like a dead connection) to answer instead of the real logic. */
  override: ((call: Call, request?: Request) => Response | 'drop' | undefined | Promise<Response | 'drop' | undefined>) | null;
  workspaces: Map<string, StandinWorkspace>;
  products: StandinProduct[];
  tokens: StandinToken[];
  /** Enables ended by a revoke by enableId: a late enable with one of these ids is refused. */
  ended: Set<string>;
  personalId(email: string): string;
  addWorkspace(id: string, name: string, owners: string[]): string;
  addProduct(workspaceId: string, name: string, slug: string, extra?: Partial<StandinProduct>): StandinProduct;
  liveTokens(): StandinToken[];
  handle: (request: Request) => Promise<Response>;
};

export function assertionIdentity(
  header: string | null | undefined,
  settings: { krnlOrigin: string; audience: string; secrets: string[]; now?: () => number },
): Identity;
export function createStandin(settings: { origin: string; krnlOrigin: string; secrets: string[]; enabled?: boolean }): Standin;

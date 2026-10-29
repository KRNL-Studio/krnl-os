// Types for whats-true-standin.mjs, so the tests that use it are checked.
export type WtProduct = {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  repo: string;
  enforced: boolean | null;
  indexedAt: number | null;
  indexError: string | null;
  krnlProject?: { id: string; name: string; url: string };
};
export type WtToken = { id: string; workspaceId: string; productId: string; token: string; krnlProject?: string; revokedAt: number | null };
export type WtCall = { path: string; method: string; command?: string; args?: Record<string, any>; status: number; token?: string };
export type WhatsTrue = {
  origin: string;
  audience: string;
  calls: WtCall[];
  workspaces: Map<string, { id: string; name: string; owners: Set<string> }>;
  products: WtProduct[];
  tokens: WtToken[];
  docs: Map<string, Array<Record<string, any>>>;
  records: Map<string, Array<Record<string, any>>>;
  facts: Map<string, Array<Record<string, any>>>;
  addWorkspace(id: string, name: string, owners: string[]): string;
  addProduct(workspaceId: string, name: string, slug: string, extra?: Partial<WtProduct>): WtProduct;
  addToken(productId: string): WtToken;
  liveTokens(): WtToken[];
  handle(request: Request): Promise<Response>;
};
export function createWhatsTrue(settings: { origin: string; krnlOrigin: string; secrets: string[] }): WhatsTrue;

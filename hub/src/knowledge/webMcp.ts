type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; untrustedContentHint?: boolean; consequentialHint?: boolean };
  execute: (args: unknown) => Promise<ToolResult>;
};
export type ModelContext = {
  registerTool: (tool: Tool, options?: { signal: AbortSignal }) => void | Promise<void>;
  unregisterTool?: (name: string) => void;
};
export type KnowledgePageActions = {
  search: (query: string, cursor?: string) => Promise<unknown>;
  open: (id: string) => Promise<unknown>;
  read: (id: string) => Promise<unknown>;
  proposeEdit: (id: string, markdown: string) => Promise<unknown>;
};

export function browserModelContext(): ModelContext | null {
  if (typeof document === 'undefined') return null;
  // The current community draft uses Document; earlier Chrome experiments used Navigator.
  const context =
    (document as Document & { modelContext?: ModelContext }).modelContext ??
    (navigator as Navigator & { modelContext?: ModelContext }).modelContext;
  return context && typeof context.registerTool === 'function' ? context : null;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function stringArg(args: Record<string, unknown>, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${key}`);
  return value;
}
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

/** No fallback shims, cross-origin exposure, credentials, or direct mutation tool. */
export function registerKnowledgeWebMcp(actions: KnowledgePageActions, context = browserModelContext()): () => void {
  if (!context) return () => {};
  const controller = new AbortController();
  const execute =
    (call: (args: Record<string, unknown>) => Promise<unknown>) =>
    async (args: unknown): Promise<ToolResult> => {
      try {
        if (controller.signal.aborted || !object(args)) throw new Error('This page tool is unavailable');
        const result = await call(args);
        if (controller.signal.aborted) throw new Error('The active workspace changed');
        return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'KRNL OS could not complete this page action. Review the active workspace and your access.',
            },
          ],
        };
      }
    };
  const tools: Tool[] = [
    {
      name: 'atlas_page_search',
      description:
        'Search readable knowledge pages in the active KRNL OS workspace. Returns cited results and a cursor for more pages.',
      inputSchema: schema({ query: { type: 'string', maxLength: 200 }, cursor: { type: 'string', maxLength: 8192 } }, [
        'query',
      ]),
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: execute((args) => {
        const query = stringArg(args, 'query', 200);
        const cursor = args.cursor === undefined ? undefined : stringArg(args, 'cursor', 8192);
        return actions.search(query, cursor);
      }),
    },
    {
      name: 'atlas_page_open',
      description: 'Open a readable knowledge page in the active KRNL OS workspace by its document id.',
      inputSchema: schema({ id: { type: 'string', maxLength: 100 } }, ['id']),
      annotations: { readOnlyHint: true },
      execute: execute((args) => actions.open(stringArg(args, 'id', 100))),
    },
    {
      name: 'atlas_page_read',
      description: 'Read a knowledge page in the active KRNL OS workspace as Markdown with its current revision.',
      inputSchema: schema({ id: { type: 'string', maxLength: 100 } }, ['id']),
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: execute((args) => actions.read(stringArg(args, 'id', 100))),
    },
    {
      name: 'atlas_page_propose_edit',
      description:
        'Stage a Markdown replacement for a knowledge page. Shows the current text and proposed text for the person to review and apply; returns an awaiting_confirmation proposal without saving.',
      inputSchema: schema(
        { id: { type: 'string', maxLength: 100 }, markdown: { type: 'string', maxLength: 200_000 } },
        ['id', 'markdown'],
      ),
      annotations: { readOnlyHint: true, consequentialHint: true },
      execute: execute((args) => {
        if (typeof args.markdown !== 'string' || args.markdown.length > 200_000) throw new Error('Invalid Markdown');
        return actions.proposeEdit(stringArg(args, 'id', 100), args.markdown);
      }),
    },
  ];
  for (const tool of tools) {
    try {
      void Promise.resolve(context.registerTool(tool, { signal: controller.signal })).catch(() => {});
    } catch {
      /* Unsupported experimental registration leaves the human UI intact. */
    }
  }
  return () => {
    controller.abort();
    // Older experiments offered unregisterTool rather than AbortSignal cleanup.
    for (const tool of tools) {
      try {
        context.unregisterTool?.(tool.name);
      } catch {
        /* Already unregistered. */
      }
    }
  };
}

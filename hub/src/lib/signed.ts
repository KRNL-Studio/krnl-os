import { aiName } from './aiName';

/** Who a message or change is from: "Claude via Rohan" when an app did it as them. */
export const signedBy = (row: { mcpClient?: string; mcpVia?: string }, name: string) =>
  row.mcpClient ? `${row.mcpClient} via ${row.mcpVia ?? name}` : aiName(name);

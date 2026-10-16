export type AtlasTool = {name:string;description:string;inputSchema:Record<string, unknown>;action:string;readOnly:boolean};
export function createTools(defaultAgent?:string): AtlasTool[];
export function runTools(): string[];
export function runPresets(mcpPath: string, node?: string): Record<'claude' | 'codex', (bin: string) => string[]>;

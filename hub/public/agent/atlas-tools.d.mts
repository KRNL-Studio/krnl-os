export type AtlasTool = {name:string;description:string;inputSchema:Record<string, unknown>;action:string;aliases:string[];readOnly:boolean;quiet?:string[]};
export function createTools(defaultAgent?:string): AtlasTool[];
export function runTools(): string[];
export function runPresets(mcpPath: string, node?: string): Record<'claude' | 'codex', (bin: string) => string[]>;
export const SERVER: string;
export const SERVER_TITLE: string;
export function findTool<T extends { name: string; aliases?: readonly string[] }>(tools: readonly T[], name: string): T | undefined;
export function unknownArguments(tool: { inputSchema?: Record<string, unknown>; quiet?: readonly string[] }, args: Record<string, unknown> | null | undefined): string[];
export function unknownArgumentsError(tool: { name: string; inputSchema?: Record<string, unknown> }, names: string[]): string;

export type AtlasTool = {name:string;description:string;inputSchema:Record<string, unknown>;action:string;readOnly:boolean};
export function createTools(defaultAgent?:string): AtlasTool[];

export const TEXT_MAX: number;
export const BLOB: RegExp;
export const SECRETS: RegExp[];
export const RULES: { re: RegExp; to: (m: string[]) => string; when?: (m: string[] & { index: number }, text: string) => boolean }[];
export function removeSecrets(text: string): { text: string; redacted: number };
export function redact(text: string): { text: string; redacted: number };
export function clean(text: string): { text: string; redacted: number };

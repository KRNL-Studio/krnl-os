import { abortable, withTimeout } from "./deadline.ts";

export type Target = { id: string; name: string; url: string };
export type Check = { error: string | null; responseMs: number };

const MAX_TARGETS = 20;
const MAX_BODY_BYTES = 16 * 1024;
const TIMEOUT_MS = 5_000;

export function readTargets(raw: string): Target[] {
  try {
    const targets = JSON.parse(raw) as Target[];
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS) {
      throw new Error();
    }
    const ids = new Set<string>();
    return targets.map(({ id, name, url }) => {
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || ids.has(id)
        || typeof name !== "string" || !name.trim() || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)
        || typeof url !== "string") {
        throw new Error();
      }
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
        throw new Error();
      }
      ids.add(id);
      return { id, name: name.trim(), url: parsed.href };
    });
  } catch {
    throw new Error("Invalid TARGETS configuration");
  }
}

async function readBody(body: ReadableStream<Uint8Array> | null) {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function checkResponse(response: Response): Promise<string | null> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return `HTTP ${response.status}`;
  }
  const text = await readBody(response.body);
  if (text === null) return "Health response too large";
  try {
    const body: unknown = JSON.parse(text);
    if (body !== null && typeof body === "object" && Object.hasOwn(body, "ok")
      && (body as { ok: unknown }).ok !== true) {
      return "Health response did not report ok";
    }
  } catch {
    const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mediaType === "application/json" || mediaType?.endsWith("+json")) {
      return "Invalid JSON health response";
    }
  }
  return null;
}

export function checkTarget(target: Target, request: typeof fetch, deadline?: AbortSignal): Promise<Check> {
  return withTimeout(TIMEOUT_MS, async (signal) => {
    const started = Date.now();
    let error: string | null;
    try {
      error = await abortable(signal, async () => {
        const response = await request(target.url, { cache: "no-store", redirect: "manual", signal });
        return checkResponse(response);
      });
    } catch {
      error = signal.aborted ? "Health check timed out" : "HTTPS request failed";
    }
    return { error, responseMs: Math.max(0, Date.now() - started) };
  }, deadline);
}

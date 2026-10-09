import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { sha256 } from './keys';
import { formHtml, type PublicForm } from '../shared/databaseFormHtml';

const response = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
export const page = httpAction(async (ctx, req) => {
  const token = new URL(req.url).pathname.split('/').pop() ?? '';
  const form = (await ctx.runQuery(internal.databaseForms.publicForm, { token })) as PublicForm | null;
  if (!form) return response(formHtml(null, '', false), 404);
  if (req.method === 'GET') return response(formHtml(form, token));
  // Vercel sets this header itself. An absent address shares one conservative bucket.
  const ip = (req.headers.get('x-vercel-forwarded-for') ?? 'unknown').split(',')[0].trim().slice(0, 100);
  const allowed = await ctx.runMutation(internal.databaseForms.attempt, { token, ipHash: await sha256(ip) });
  if (allowed) {
    try {
      let size = 0;
      const chunks: Uint8Array[] = [];
      const reader = req.body?.getReader();
      if (reader)
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 65_536) {
            await reader.cancel();
            throw new Error('too large');
          }
          chunks.push(part.value);
        }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      let raw: unknown;
      const type = req.headers.get('content-type')?.split(';')[0];
      if (type === 'application/json') raw = JSON.parse(text);
      else if (type === 'application/x-www-form-urlencoded') {
        const params = new URLSearchParams(text);
        const values: Record<string, unknown> = {};
        for (const [key, value] of params) {
          if (Object.prototype.hasOwnProperty.call(values, key))
            values[key] = [...(Array.isArray(values[key]) ? values[key] : [values[key]]), value];
          else Object.defineProperty(values, key, { value, enumerable: true, writable: true, configurable: true });
        }
        raw = values;
      } else throw new Error('content type');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('values');
      const values = raw as Record<string, unknown>;
      if (values._atlas_contact !== undefined && values._atlas_contact !== '') throw new Error('honeypot');
      delete values._atlas_contact;
      const result = await ctx.runMutation(internal.databaseForms.submit, { token, values });
      if (result?.errors) {
        const current = (await ctx.runQuery(internal.databaseForms.publicForm, { token })) as PublicForm | null;
        if (!current) return response(formHtml(null, ''), 404);
        return response(formHtml(current, token, false, { answers: values, errors: result.errors }), 422);
      }
    } catch {
      /* Malformed requests, abuse and unavailable internal defaults remain silent. */
    }
  }
  if (form.redirect)
    return new Response(null, {
      status: 303,
      headers: { 'location': form.redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
  return response(formHtml(form, token, true));
});

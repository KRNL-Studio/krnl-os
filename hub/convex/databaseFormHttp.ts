import { httpAction, type ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import { FORM_BODY_LIMIT, formHtml, type FormFeedback, type PublicForm } from '../shared/databaseFormHtml';
import { BASELINE_HEADERS } from '../shared/securityHeaders';

const response = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      // Not the site-wide policy: a form page's own is narrower (vercel.json leaves /api/forms/ out).
      ...BASELINE_HEADERS,
    },
  });
class TooLarge extends Error {}
class Malformed extends Error {}

/** Reads the submitted answers, bounded by FORM_BODY_LIMIT. */
async function readValues(req: Request): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = req.body?.getReader();
  if (reader)
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > FORM_BODY_LIMIT) {
        await reader.cancel();
        throw new TooLarge();
      }
      chunks.push(part.value);
    }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let raw: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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
    } else throw new Malformed();
  } catch {
    throw new Malformed();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Malformed();
  return raw as Record<string, unknown>;
}

/** The form as it stands now, with the answers kept so the respondent can correct and resend. */
async function rerender(ctx: ActionCtx, token: string, status: number, feedback: FormFeedback) {
  const current = (await ctx.runQuery(internal.databaseForms.publicForm, { token })) as PublicForm | null;
  if (!current) return response(formHtml(null, ''), 404);
  return response(formHtml(current, token, false, feedback), status);
}

const notice = (answers: Record<string, unknown>, message: string, errors: Record<string, string> = {}) => ({
  answers,
  errors,
  notice: message,
});

function success(form: PublicForm, token: string) {
  if (form.redirect)
    return new Response(null, {
      status: 303,
      headers: { location: form.redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
  return response(formHtml(form, token, true));
}

export const page = httpAction(async (ctx, req) => {
  const token = new URL(req.url).pathname.split('/').pop() ?? '';
  if (req.method === 'GET') {
    // Opening a form is free to anyone, so it is limited per address. Sending one is limited further down.
    const turn = await ctx.runMutation(internal.publicLimits.take, { page: 'formPage' });
    if (!turn.ok) {
      const busy = response(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Too many requests</title></head><body><p>Too many requests. Wait a minute, then try again.</p></body></html>',
        429,
      );
      busy.headers.set('retry-after', String(Math.ceil(turn.retryAfter / 1000)));
      return busy;
    }
  }
  const form = (await ctx.runQuery(internal.databaseForms.publicForm, { token })) as PublicForm | null;
  if (!form) return response(formHtml(null, '', false), 404);
  if (req.method === 'GET') return response(formHtml(form, token));
  // A submission is reported as received only after it has been saved. Every other outcome is a visible
  // response. The one deliberate silent success is the honeypot, which exists to fool bots.
  let values: Record<string, unknown>;
  try {
    values = await readValues(req);
  } catch (error) {
    if (error instanceof TooLarge)
      return rerender(
        ctx,
        token,
        413,
        notice({}, 'Your answers are too long to submit. Shorten the longest answers and try again.'),
      );
    return rerender(ctx, token, 400, notice({}, 'We could not read your submission. Reload the page and try again.'));
  }
  const allowed = await ctx.runMutation(internal.databaseForms.attempt, { token });
  if (allowed === 'unavailable') return response(formHtml(null, ''), 404);
  if (allowed === 'limited')
    return rerender(
      ctx,
      token,
      429,
      notice(values, 'Too many submissions from your network. Wait a minute, then try again.'),
    );
  if (values._atlas_contact !== undefined && values._atlas_contact !== '') return success(form, token);
  delete values._atlas_contact;
  try {
    const result = await ctx.runMutation(internal.databaseForms.submit, { token, values });
    if (result?.errors)
      return rerender(ctx, token, 422, notice(values, 'Please check the marked answers and try again.', result.errors));
  } catch (error) {
    // The form was disabled or deleted after it loaded: nothing was saved.
    if ((error as { data?: { code?: unknown } })?.data?.code === 'not_found') return response(formHtml(null, ''), 404);
    // Capacity or a failed write: the transaction rolled back, so keep the answers for a retry.
    return rerender(
      ctx,
      token,
      503,
      notice(values, 'We could not save your response. Your answers are still here. Please try again.'),
    );
  }
  return success(form, token);
});

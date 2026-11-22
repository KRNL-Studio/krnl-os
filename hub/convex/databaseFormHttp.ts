import { httpAction, type ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import { FORM_ANSWER_PREFIX, FORM_BODY_LIMIT, FORM_ENCODED_LIMIT, TURNSTILE_ORIGIN, formHtml } from '../shared/databaseFormHtml';
import type { FormFeedback, PublicForm } from '../shared/databaseFormHtml';
import { BASELINE_HEADERS } from '../shared/securityHeaders';
import { TURNSTILE_FIELD, challenge, verdict, type Challenge } from './lib/turnstile';

// With Turnstile on, the page may load its one script, frame the widget and let it call home. Nothing else.
const policy = (check: boolean) =>
  `default-src 'none'; ${check ? `script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; connect-src ${TURNSTILE_ORIGIN}; ` : ''}style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
const response = (body: string, status = 200, check = false) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': policy(check),
      'referrer-policy': 'no-referrer',
      // Not the site-wide policy: a form page's own is narrower (vercel.json leaves /api/forms/ out).
      ...BASELINE_HEADERS,
    },
  });
class TooLarge extends Error {}
class Malformed extends Error {}

const encoded = (req: Request) => new URL(req.url).searchParams.get('answers') === '1';
async function readValues(req: Request): Promise<Record<string, unknown>> {
  const limit = encoded(req) ? FORM_ENCODED_LIMIT : FORM_BODY_LIMIT;
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = req.body?.getReader();
  if (reader)
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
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
async function rerender(
  ctx: ActionCtx,
  token: string,
  status: number,
  feedback: FormFeedback,
  check: Challenge | null,
) {
  const current = (await ctx.runQuery(internal.databaseForms.publicForm, { token })) as PublicForm | null;
  if (!current) return response(formHtml(null, ''), 404);
  return response(formHtml(current, token, false, feedback, check?.siteKey), status, !!check);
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

const UNREADABLE = 'We could not read your submission. Reload the page and try again.';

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
  const setup = challenge();
  if (setup === 'incomplete') {
    console.error(
      '[forms] Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither. Forms take no answers until then.',
    );
    return rerender(
      ctx,
      token,
      503,
      notice({}, 'This form cannot take responses right now. Please try again later.'),
      null,
    );
  }
  if (req.method === 'GET') return response(formHtml(form, token, false, undefined, setup?.siteKey), 200, !!setup);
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
        setup,
      );
    return rerender(ctx, token, 400, notice({}, UNREADABLE), setup);
  }
  // Bots are sent away before anything is spent: the trap is counted on its own, so a flood of them never
  // uses up the per-form budget that real people share.
  if (values._atlas_contact !== undefined && values._atlas_contact !== '') {
    await ctx.runMutation(internal.databaseForms.trap, { token });
    return success(form, token);
  }
  delete values._atlas_contact;
  const versioned = encoded(req);
  const legacyQuestion = !versioned && form.fields.some((field) => field.propertyId === TURNSTILE_FIELD);
  const proof = values[TURNSTILE_FIELD];
  if (setup || !legacyQuestion) delete values[TURNSTILE_FIELD];
  // On an old page with the check on, the two values used the same name. Ask again on the new page.
  if (legacyQuestion && setup)
    return rerender(
      ctx,
      token,
      400,
      notice(values, 'Re-enter the marked answer, complete the check and submit again.', {
        [TURNSTILE_FIELD]: 'Re-enter this answer.',
      }),
      setup,
    );
  if (versioned) {
    const entries = Object.entries(values).map(([key, value]) => [key.startsWith(FORM_ANSWER_PREFIX) ? key.slice(FORM_ANSWER_PREFIX.length) : key, value] as const);
    values = Object.fromEntries(entries);
    if (Object.keys(values).length !== entries.length) return rerender(ctx, token, 400, notice({}, UNREADABLE), setup);
  }
  if (setup && (typeof proof !== 'string' || !proof))
    return rerender(ctx, token, 400, notice(values, 'Complete the check, then submit again.'), setup);
  const allowed = await ctx.runMutation(internal.databaseForms.attempt, { token });
  if (allowed === 'unavailable') return response(formHtml(null, ''), 404);
  if (allowed === 'limited')
    return rerender(
      ctx,
      token,
      429,
      notice(values, 'Too many submissions from your network. Wait a minute, then try again.'),
      setup,
    );
  if (setup) {
    const checked = await verdict(setup.secret, proof as string);
    if (checked === 'failed')
      return rerender(ctx, token, 403, notice(values, 'The check did not pass. Try it again, then submit.'), setup);
    if (checked === 'unavailable')
      return rerender(
        ctx,
        token,
        503,
        notice(values, 'We could not run the check. Your answers are still here. Please try again.'),
        setup,
      );
  }
  try {
    const result = await ctx.runMutation(internal.databaseForms.submit, { token, values });
    if (result?.errors)
      return rerender(
        ctx,
        token,
        422,
        notice(values, 'Please check the marked answers and try again.', result.errors),
        setup,
      );
    if (result?.invalid) return rerender(ctx, token, 400, notice(values, UNREADABLE), setup);
    if (result?.full)
      return rerender(
        ctx,
        token,
        429,
        notice(values, 'This form has reached its limit for today. Please try again tomorrow.'),
        setup,
      );
  } catch (error) {
    const code = (error as { data?: { code?: unknown } })?.data?.code;
    // The form was disabled or deleted after it loaded: nothing was saved.
    if (code === 'not_found') return response(formHtml(null, ''), 404);
    // Capacity or a failed write: the transaction rolled back, so keep the answers for a retry.
    return rerender(
      ctx,
      token,
      503,
      notice(values, 'We could not save your response. Your answers are still here. Please try again.'),
      setup,
    );
  }
  return success(form, token);
});

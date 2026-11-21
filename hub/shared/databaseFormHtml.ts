export type PublicForm = {
  name: string;
  thankYou: string;
  redirect?: string;
  fields: {
    propertyId: string;
    label: string;
    help: string;
    required: boolean;
    type: string;
    min?: number;
    max?: number;
    options?: { id: string; name: string }[];
  }[];
};
/** What the page says it is, in the tab title and above the form. */
const BRAND = 'KRNL OS';
/** Where Cloudflare Turnstile loads from; the page's CSP lets this origin in when Turnstile is on. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
/** Largest encoded submission the public form accepts, in bytes. */
export const FORM_BODY_LIMIT = 256 * 1024;
/** Saved responses a form takes in a day unless its owner sets another number. */
export const FORM_DAILY_DEFAULT = 500;
/** The most an owner may allow in a day. */
export const FORM_DAILY_MAX = 10_000;
/** Longest text answer the form accepts. At nine encoded bytes per character a full answer still fits FORM_BODY_LIMIT. */
export const FORM_TEXT_LIMIT = 20_000;
/** The dot keeps question names separate from property IDs and form controls. */
export const FORM_ANSWER_PREFIX = 'answer.';
/** The renderer can add a prefix to 100 questions with up to 200 selections each. */
export const FORM_ENCODED_LIMIT = FORM_BODY_LIMIT + 100 * 200 * FORM_ANSWER_PREFIX.length;
export type FormFeedback = { answers: Record<string, unknown>; errors: Record<string, string>; notice?: string };
const escape = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const own = (record: Record<string, unknown> | undefined, key: string) =>
  record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
const answerText = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if ('start' in value && typeof value.start === 'string') return value.start;
    return JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
};
/** `siteKey` adds the Turnstile check. Leave it out and the page is as it always was. */
export function formHtml(
  form: PublicForm | null,
  token: string,
  submitted = false,
  feedback?: FormFeedback,
  siteKey?: string,
) {
  const title = form?.name ?? 'Form unavailable';
  const body = !form
    ? '<p>This form is no longer available.</p>'
    : submitted
      ? `<p role="status">${escape(form.thankYou)}</p>`
      : `${feedback ? `<p role="alert" class="error">${escape(feedback.notice ?? 'Please check the marked answers and try again.')}</p>` : ''}<form method="post" action="/api/forms/${escape(token)}?answers=1">
    ${form.fields
      .map((f, i) => {
        const id = `f${i}`;
        const error = own(feedback?.errors, f.propertyId);
        const raw = own(feedback?.answers, f.propertyId);
        const value = answerText(raw);
        const selected = (Array.isArray(raw) ? raw : [raw]).map(answerText);
        const describedBy = [f.help ? `${id}-help` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ');
        const attrs = `id="${id}" name="${FORM_ANSWER_PREFIX}${escape(f.propertyId)}"${f.required ? ' required' : ''}${error ? ' aria-invalid="true"' : ''}${describedBy ? ` aria-describedby="${describedBy}"` : ''}`;
        const options = (f.options ?? [])
          .map(
            (o) =>
              `<option value="${escape(o.id)}"${selected.includes(o.id) ? ' selected' : ''}>${escape(o.name)}</option>`,
          )
          .join('');
        const stale = selected
          .filter((v) => v && !f.options?.some((o) => o.id === v))
          .map((v) => `<option value="${escape(v)}" selected disabled>Previous choice (unavailable)</option>`)
          .join('');
        const type =
          error && ['number', 'date'].includes(f.type)
            ? 'text'
            : ((
                {
                  number: 'number',
                  checkbox: 'checkbox',
                  date: 'date',
                  email: 'email',
                  url: 'url',
                  phone: 'tel',
                } as Record<string, string>
              )[f.type] ?? 'text');
        const input =
          f.type === 'text'
            ? `<textarea ${attrs} maxlength="${FORM_TEXT_LIMIT}" rows="4">${escape(value)}</textarea>`
            : ['select', 'status', 'multi_select'].includes(f.type)
              ? `<select ${attrs}${f.type === 'multi_select' ? ' multiple' : ''}>${f.type === 'multi_select' ? '' : '<option value="">Choose…</option>'}${stale}${options}</select>`
              : `<input ${attrs} type="${type}"${
                  f.type === 'checkbox'
                    ? ` value="true"${raw === true || raw === 'true' ? ' checked' : ''}`
                    : ` value="${escape(value)}"${type === 'number' ? ` step="any"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''}` : ' maxlength="2000"'}`
                }>`;
        return `<div class="field"><label for="${id}">${escape(f.label)}${f.required ? '<span aria-hidden="true"> *</span>' : ''}</label>${input}${f.help ? `<p id="${id}-help" class="help">${escape(f.help)}</p>` : ''}${error ? `<p id="${id}-error" class="error">${escape(answerText(error))}</p>` : ''}</div>`;
      })
      .join('')}
    <div class="trap" aria-hidden="true"><label for="contact">Leave this empty</label><input id="contact" name="_atlas_contact" tabindex="-1" autocomplete="off"></div>
    ${siteKey ? `<div class="field"><div class="cf-turnstile" data-sitekey="${escape(siteKey)}"></div><noscript><p class="help">Turn on JavaScript to complete the check.</p></noscript></div>` : ''}
    <button type="submit">Submit</button></form>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escape(title)} · ${BRAND}</title>${siteKey ? `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>` : ''}<style>
    :root{color-scheme:light dark;font-family:system-ui,sans-serif;background:#faf9f7;color:#252420}*{box-sizing:border-box}body{margin:0;padding:24px 16px}main{max-width:600px;margin:32px auto;background:#fff;border:1px solid #e5e3de;border-radius:14px;padding:clamp(20px,5vw,40px)}h1{font-size:26px;line-height:1.3;margin:0 0 24px;overflow-wrap:anywhere}.brand{font-size:13px;color:#696761;letter-spacing:.08em;margin-bottom:20px}.field{margin-bottom:20px}label{display:block;font-size:15px;font-weight:600;margin-bottom:8px}input,textarea,select{width:100%;font:inherit;background:transparent;color:inherit;border:1px solid #bcb9b1;border-radius:6px;padding:10px}input[type=checkbox]{width:22px;height:22px}input:focus,textarea:focus,select:focus,button:focus-visible{outline:3px solid #ada5ff;outline-offset:2px}.help{font-size:13px;color:#696761;margin:7px 0}.error{color:#9c3030;font-size:14px;overflow-wrap:anywhere}[aria-invalid=true]{border-color:#9c3030}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:6px;color:#fff;background:#5b4bff;cursor:pointer}@media(prefers-color-scheme:dark){:root{background:#171716;color:#f3f2ee}button{background:#7b6dff}main{background:#232321;border-color:#44443f}.brand,.help{color:#bcb9b1}.error{color:#ffb4a2}[aria-invalid=true]{border-color:#ffb4a2}}@media(max-width:480px){main{margin:8px auto}button{width:100%}}
  </style></head><body><main><div class="brand">${BRAND}</div><h1>${escape(title)}</h1>${body}</main></body></html>`;
}

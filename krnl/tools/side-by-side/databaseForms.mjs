/* TS: databaseForms.ts and the form actions of databaseAgent.ts: a database and forms belonging only to
   this script, saved, listed, changed, watched and removed, by the app and by an agent's key, with each
   refusal the app's calls and the agent's actions reach without a public link. Then the public page
   (databaseFormHttp.ts) for links that are no form, and for the paths and methods no route takes, each
   compared with the headers that come with it.
   Not called: a publish that succeeds, since it makes a fresh random token that the two sides cannot
   share (the Rust tests in krnl-api's database_forms/tests.rs and database_form_http/tests.rs cover
   publishing, a working link's page and answers, and the rate limits), and anything timed. Only
   publish's refusal is called. */
import { agent, http, m, mayFail, missing, q } from './lib.mjs';

const BOT = 'Form Side Bot';
const NO_FORM = missing(10131);
const props = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'email', name: 'Email', type: 'email' },
  { id: 'status', name: 'Status', type: 'select', settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] } },
  { id: 'owner', name: 'Owner', type: 'person' },
];
const question = (propertyId, required = false) => ({ propertyId, label: `Question ${propertyId}`, help: '', required });
const form = (s, more = {}) => ({
  databaseId: s.formDatabase,
  name: 'Contact us',
  fields: [question('title', true), question('email')],
  defaults: { status: 'new' },
  thankYou: 'We will be in touch.',
  ...more,
});
/** What a form page says about itself (databaseFormHttp.ts:16 response), and what a path no route takes
 *  answers with (hub/server/handler.ts:78 json). The site-wide headers are not compared: today's dev server
 *  adds them to every path vercel.json gives them to, and the core does not. */
const PAGE = ['content-type', 'cache-control', 'content-security-policy', 'referrer-policy', 'x-content-type-options', 'permissions-policy', 'strict-transport-security'];
const NO_ROUTE = ['content-type', 'cache-control', 'allow'];
const page = (url, { method = 'GET', body, compare = PAGE } = {}) =>
  http('databaseFormHttp:page', () => ({
    url,
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
    compare,
  }));
const call = (action, args = () => ({}), keep, pick) =>
  agent(action, (s) => ({ key: s.formAgentKey, agent: BOT, args: { database: s.formDatabase, ...args(s) } }), keep, pick);

export default [
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Form leads', properties: props }), 'formDatabase'),
  q('databaseForms:list', (s) => ({ databaseId: s.formDatabase })),
  // save answers the form's id.
  m('databaseForms:save', (s) => form(s), 'contactForm'),
  m('databaseForms:save', (s) => form(s, { name: ' ' })),
  m('databaseForms:save', (s) => form(s, { fields: [question('title'), question('title')] })),
  m('databaseForms:save', (s) => form(s, { fields: [question('missing')] })),
  m('databaseForms:save', (s) => form(s, { fields: [question('owner')] })),
  m('databaseForms:save', (s) => form(s, { defaults: { title: 'Preset' } })),
  m('databaseForms:save', (s) => form(s, { defaults: { status: 'missing' } })),
  m('databaseForms:save', (s) => form(s, { redirect: 'javascript:alert(1)' })),
  m('databaseForms:save', (s) => form(s, { dailyLimit: 0 })),
  m('databaseForms:save', (s) => form(s, { dailyLimit: 1.5 })),
  // NaN, Infinity and -Infinity as the wire carries a number JSON cannot hold: Convex's $float, the
  // little-endian bytes in base64, which today's handler decodes before the function runs.
  ...['AAAAAAAA+H8=', 'AAAAAAAA8H8=', 'AAAAAAAA8P8='].map((bytes) => m('databaseForms:save', (s) => form(s, { dailyLimit: { $float: bytes } }))),
  m('databaseForms:save', (s) => form(s, { formId: NO_FORM })),
  // An argument the validator does not name, and the required `defaults` left out.
  m('databaseForms:save', (s) => form(s, { colour: 'blue' })),
  m('databaseForms:save', (s) => { const { defaults, ...rest } = form(s); return rest; }),
  m('databaseForms:save', (s) => form(s, { formId: s.contactForm, name: 'Enquiries', redirect: 'https://example.com/thanks', dailyLimit: 20 })),
  // Without a number or a redirect, the number stays and the redirect goes.
  m('databaseForms:save', (s) => form(s, { formId: s.contactForm, name: 'Enquiries' })),
  m('databaseForms:save', (s) => form(s, { name: 'Newsletter', fields: [question('email', true)], defaults: {} }), 'newsletterForm'),
  q('databaseForms:list', (s) => ({ databaseId: s.formDatabase })),
  m('databaseForms:publish', (s) => ({ databaseId: s.formDatabase, formId: NO_FORM, enabled: true })),
  m('databaseForms:watch', (s) => ({ databaseId: s.formDatabase, watching: true })),
  q('databaseForms:watching', (s) => ({ databaseId: s.formDatabase })),
  m('databaseForms:watch', (s) => ({ databaseId: s.formDatabase, watching: false })),
  q('databaseForms:watching', (s) => ({ databaseId: s.formDatabase })),
  m('databaseForms:remove', (s) => ({ databaseId: s.formDatabase, formId: s.newsletterForm })),
  m('databaseForms:remove', (s) => ({ databaseId: s.formDatabase, formId: s.newsletterForm })),
  q('databaseForms:list', (s) => ({ databaseId: s.formDatabase })),

  // keys:create returns { key, id }; only this key's first name, BOT, is used afterwards.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Database forms side by side' }), 'formAgentKey', (v) => v.key)),
  call('db_forms'),
  // db_form_save answers the form as db_forms shows it.
  call('db_form_save', () => ({
    name: 'Sign up',
    questions: ['Name', { property: 'email', label: 'Your email', required: true }],
    defaults: { Status: 'New' },
    thank_you: 'Thanks.',
    redirect: 'https://example.com/signed-up',
    daily_limit: 5,
  }), 'agentForm', (v) => v.result.id),
  call('db_form_save', () => ({ form: 'sign up', name: 'Agent sign up', redirect: null })),
  call('db_form_save', () => ({ name: 'Empty' })),
  call('db_form_save', () => ({ name: 'X', questions: 'Name' })),
  call('db_form_save', () => ({ name: 'X', questions: ['Missing'] })),
  call('db_form_save', () => ({ name: 'X', questions: ['Owner'] })),
  call('db_form_save', () => ({ name: 'X', questions: [{ property: 'Name', requred: true }] })),
  call('db_form_save', () => ({ name: 'X', questions: [{ property: 'Name', required: 'true' }] })),
  call('db_form_save', () => ({ name: 'X', questions: [{ property: 'Name', label: 7 }] })),
  call('db_form_save', (s) => ({ form: s.agentForm, redirect: 'ftp://example.com' })),
  call('db_form_save', (s) => ({ form: s.agentForm, daily_limit: true })),
  call('db_form_save', (s) => ({ form: s.agentForm, defaults: { Missing: 1 } })),
  call('db_form_save', (s) => ({ form: s.agentForm, thank_you: 7 })),
  call('db_forms'),
  call('db_form_delete'),
  call('db_form_delete', () => ({ form: 'Nope' })),
  call('db_form_delete', (s) => ({ form: s.agentForm })),
  call('db_form_delete', () => ({ form: 'Enquiries' })),
  call('db_forms'),
  q('databaseForms:list', (s) => ({ databaseId: s.formDatabase })),

  // Links that are no form get the same page, the trailing slash dropped, and sending to one saves nothing.
  page(`/api/forms/${'a'.repeat(64)}`),
  page('/api/forms/nope'),
  page('/api/forms/nope/'),
  page('/api/forms/nested/nope'),
  page('/api/forms/nope', { method: 'POST', body: JSON.stringify({ title: 'Nobody', email: 'nobody@example.com' }) }),
  // No route: the bare prefix with or without slashes, a method the route does not take, and HEAD.
  page('/api/forms', { compare: NO_ROUTE }),
  page('/api/forms/', { compare: NO_ROUTE }),
  page('/api/forms//', { compare: NO_ROUTE }),
  page('/api/forms/nope', { method: 'PUT', compare: NO_ROUTE }),
  page('/api/forms/nope', { method: 'HEAD', compare: NO_ROUTE }),
];

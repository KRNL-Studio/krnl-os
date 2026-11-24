/* The security headers KRNL OS sends, in one place.

   vercel.json cannot import anything, so it holds a copy of `vercelHeaderRules()`; the test in
   tests/security-headers.test.ts fails, and prints the rules to paste, when the two differ. The verify
   skill's dev server (server/vite.ts) sends the same headers from this module, so a page checked there
   meets the policy it meets in production.

   Three paths are left out of the site-wide rule because their functions send their own, narrower policy:
   the dev mode frame (only the site's own addresses may frame it), the public form pages, and the sign-in
   hand-off to what changed? (its responses say Referrer-Policy: no-referrer, where the site says
   strict-origin-when-cross-origin, and a browser given both takes the last). They add `BASELINE_HEADERS`
   themselves. Two copies of a Content-Security-Policy would both be enforced.

   The widget sandbox (/widget-sandbox.html) is left out too, and has a rule of its own: the site's
   `script-src 'self'` would block its inline runtime, so it gets only WIDGET_SANDBOX_HEADERS, the same as
   WIDGET_SANDBOX_RESPONSE_HEADERS in src/components/intelligent-ui/widgetBridge.ts (a test keeps them equal,
   and krnl-api sends the same). */

/** KRNL OS's own address, for the one header that has to name an origin. */
export const APP_ORIGIN = 'https://os.krnl.studio';

/** Paths whose function sends its own headers (convex/http.ts, convex/databaseFormHttp.ts, server/sso.ts). */
const OWN_POLICY = 'api/devmode/frame|api/forms/|api/auth/sso/|widget-sandbox\\.html$';

/** The widget sandbox document's one exact path. */
export const WIDGET_SANDBOX_PATH = '/widget-sandbox.html';

/** The sandbox document's own policy, the same as its <meta>: inline script and style, nothing else. */
export const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/** What the sandbox is sent with, and the only Content-Security-Policy it may have. */
export const WIDGET_SANDBOX_HEADERS = {
  'Content-Security-Policy': `${WIDGET_CSP}; frame-ancestors 'self'; sandbox allow-scripts`,
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
} as const;

/** What the dev server adds on top of production's policy. Never used in production. */
export type DevAdditions = {
  /** `sha256-…` hashes of the inline scripts the dev server puts on every page (React's refresh preamble). */
  scriptHashes?: string[];
  /** Extra origins the page may connect to (the dev server's own websocket). */
  connect?: string[];
};

/**
 * The browser's policy for a page of the app.
 *
 * Scripts come from this site only: no inline script, no eval, no other host. Styles allow inline
 * rules because the editor, the board canvas and React's style attributes write them. Pictures,
 * video and audio may come from any https address, because link previews and avatars name pictures
 * on other sites and a media block in a document may point at a file anywhere. Media cannot run
 * script, so this costs nothing in safety.
 * The one other place the app connects to is Supabase Realtime, whose address is set per
 * deployment (VITE_SUPABASE_URL), so it is allowed by domain.
 */
export function contentSecurityPolicy({ scriptHashes = [], connect = [] }: DevAdditions = {}): string {
  const directives: [string, string[]][] = [
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", ...scriptHashes.map((hash) => `'${hash}'`)]],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:', 'blob:', 'https:']],
    ['font-src', ["'self'", 'data:']],
    ['connect-src', ["'self'", 'https://*.supabase.co', 'wss://*.supabase.co', ...connect]],
    ['media-src', ["'self'", 'blob:', 'data:', 'https:']],
    ['frame-src', ["'self'"]],
    ['worker-src', ["'self'", 'blob:']],
    ['manifest-src', ["'self'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'self'"]],
  ];
  return directives.map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
}

/** Features the app never uses, switched off for the page and everything it embeds. */
export const PERMISSIONS_POLICY = [
  'accelerometer',
  'camera',
  'display-capture',
  'geolocation',
  'gyroscope',
  'hid',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'serial',
  'usb',
]
  .map((feature) => `${feature}=()`)
  .join(', ');

/** One year, every subdomain of the host, and no preload: a browser may be taken off the list again. */
export const STRICT_TRANSPORT_SECURITY = 'max-age=31536000; includeSubDomains';

/** What every response carries, whatever else it says about itself. */
export const BASELINE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'permissions-policy': PERMISSIONS_POLICY,
  'strict-transport-security': STRICT_TRANSPORT_SECURITY,
} as const;

export type HeaderRule = { source: string; headers: { key: string; value: string }[] };

const pair = (key: string, value: string) => ({ key, value });

/** The headers vercel.json carries, in the order it carries them. */
export function vercelHeaderRules(): HeaderRule[] {
  return [
    {
      source: `/((?!${OWN_POLICY}).*)`,
      headers: [
        pair('Content-Security-Policy', contentSecurityPolicy()),
        pair('X-Frame-Options', 'SAMEORIGIN'),
        pair('Referrer-Policy', 'strict-origin-when-cross-origin'),
        pair('X-Content-Type-Options', BASELINE_HEADERS['x-content-type-options']),
        pair('Permissions-Policy', PERMISSIONS_POLICY),
        pair('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY),
      ],
    },
    /* The widget sandbox: its own headers only, and the baseline's other two. */
    {
      source: '/widget-sandbox\\.html',
      headers: [
        ...Object.entries(WIDGET_SANDBOX_HEADERS).map(([key, value]) => pair(key, value)),
        pair('Permissions-Policy', PERMISSIONS_POLICY),
        pair('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY),
      ],
    },
    /* Vercel answers every static file with `access-control-allow-origin: *`. A page that any site could
       read with a script of its own is not wanted, so documents name KRNL OS instead. Scripts, styles,
       fonts and the keys other sites fetch (/devmode*.js, /.well-known/*) are left alone: they have a
       dot in their name, and these two sources do not. */
    { source: '/((?!api/)[^.]*)', headers: [pair('Access-Control-Allow-Origin', APP_ORIGIN)] },
    { source: '/(agent/join|canvas/index|index)\\.html', headers: [pair('Access-Control-Allow-Origin', APP_ORIGIN)] },
  ];
}

/** Every security header name those rules set, lower-cased. Cache-Control is the sandbox's, but other rules
 *  in vercel.json set it for assets, so it is not one of these. */
export const SECURITY_HEADER_NAMES = [
  ...new Set(vercelHeaderRules().flatMap((rule) => rule.headers.map((h) => h.key.toLowerCase()))),
].filter((name) => name !== 'cache-control');

/** Whether a rule's source applies to a path. Vercel's sources used here are plain regular expressions. */
export function ruleApplies(rule: HeaderRule, pathname: string): boolean {
  return new RegExp(`^${rule.source}$`).test(pathname);
}

/** The headers production sends for a path, lower-cased, from the rules above. */
export function securityHeadersFor(pathname: string, additions: DevAdditions = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of vercelHeaderRules()) {
    if (!ruleApplies(rule, pathname)) continue;
    for (const { key, value } of rule.headers) {
      // The dev server's additions go into the site's policy only, never the sandbox's own.
      const site = key === 'Content-Security-Policy' && value === contentSecurityPolicy();
      out[key.toLowerCase()] = site ? contentSecurityPolicy(additions) : value;
    }
  }
  return out;
}

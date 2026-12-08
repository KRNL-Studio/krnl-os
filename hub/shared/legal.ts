// The public pages and which version of the Terms a person must have accepted.

/** Controls whether the pages and Terms acceptance are live in production. While off, production has no
 *  pages, no footer links and no Terms to accept; local development and verification show the pages. */
export const LEGAL_LIVE = true;

/** Raise this when the Terms change in a way people must accept again. */
export const TERMS_VERSION = 1;

export const LEGAL_PAGES = [
  { slug: 'privacy', label: 'Privacy', title: 'Privacy Policy' },
  { slug: 'terms', label: 'Terms', title: 'Terms of Service' },
  { slug: 'refunds', label: 'Refunds', title: 'Refund and Cancellation Policy' },
  { slug: 'dpa', label: 'DPA', title: 'Data Processing Addendum' },
  { slug: 'security', label: 'Security', title: 'Security' },
  { slug: 'pricing', label: 'Pricing', title: 'Pricing' },
  { slug: 'contact', label: 'Contact', title: 'Contact' },
  { slug: 'docs', label: 'Docs', title: 'Getting started with KRNL Cloud' },
  { slug: 'docs/billing', label: 'Billing', title: 'KRNL Cloud billing' },
  { slug: 'docs/export', label: 'Export and support', title: 'Exporting your workspace and getting help' },
  { slug: 'download', label: 'Download', title: 'Download KRNL OS' },
] as const;

export type LegalSlug = (typeof LEGAL_PAGES)[number]['slug'];

/** Whether someone must accept the Terms before going on: never while the pages are off. */
export const needsTerms = (live: boolean, accepted: { version: number } | undefined) =>
  live && (accepted?.version ?? 0) < TERMS_VERSION;

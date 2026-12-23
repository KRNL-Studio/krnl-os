// Publishing the Cloud policies does not ask existing KRNL OS accounts to accept them again.
// Cloud records the versions shown at checkout separately.
export const REQUIRE_TERMS_ACCEPTANCE = false;

/** Account acceptance version. Keep this in step with users.acceptTerms in krnl-api. */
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

/** Pages a link may already point at (the download page, the KRNL Cloud guides). While the pages are off they say
 *  they are not published yet (src/pages/NotPublished.tsx), rather than asking a visitor to sign in. */
export const HELD_PAGES = ['download', 'docs', 'docs/billing', 'docs/export'] as const satisfies readonly LegalSlug[];

export type HeldSlug = (typeof HELD_PAGES)[number];

/** Whether someone must accept the Terms before going on. */
export const needsTerms = (live: boolean, accepted: { version: number } | undefined) =>
  live && (accepted?.version ?? 0) < TERMS_VERSION;

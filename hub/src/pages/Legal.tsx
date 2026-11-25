// Privacy, Terms, Refunds, DPA, Security, Pricing and Contact (KOB-16). The text is in ./legal/*.md. A fact still to come from Rohit
// is written [confirm: …] and shown highlighted, and every page says it is a draft until the pages go live.
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from 'react-router';
import { Logo } from '@/shell/Logo';
import { LEGAL_LIVE, LEGAL_PAGES, type LegalSlug } from '../../shared/legal';
import { LegalLinks } from '@/shell/LegalLinks';
import privacy from './legal/privacy.md?raw';
import terms from './legal/terms.md?raw';
import refunds from './legal/refunds.md?raw';
import dpa from './legal/dpa.md?raw';
import security from './legal/security.md?raw';
import pricing from './legal/pricing.md?raw';
import contact from './legal/contact.md?raw';
import { withoutFrontMatter } from './legal/frontMatter';

const TEXT: Record<LegalSlug, string> = { privacy, terms, refunds, dpa, security, pricing, contact };

/** "[confirm: …]" becomes a link to #confirm, which renders as a highlight rather than a link. */
const marked = (md: string) => md.replace(/\[confirm: ([^\]]+)\]/g, '[confirm: $1](#confirm)');

function Anchor({ href, children }: { href?: string; children?: ReactNode }) {
  if (href === '#confirm') return <mark className="rounded bg-warning-bg px-1 text-warning-fg">{children}</mark>;
  if (href?.startsWith('/'))
    return (
      <Link to={href} className="underline underline-offset-2">
        {children}
      </Link>
    );
  return (
    <a href={href} className="underline underline-offset-2">
      {children}
    </a>
  );
}

export function LegalPage({ slug }: { slug: LegalSlug }) {
  const page = LEGAL_PAGES.find((p) => p.slug === slug)!;
  return (
    <div className="min-h-dvh bg-background">
      <header className="mx-auto flex max-w-2xl items-center px-4 pt-6 sm:px-6">
        <Link to="/" className="flex items-center gap-2 text-md font-semibold tracking-[-0.02em]">
          <Logo className="size-6" /> KRNL OS
        </Link>
      </header>
      <main className="mx-auto max-w-2xl px-4 pt-10 pb-16 sm:px-6">
        {!LEGAL_LIVE && (
          <p role="note" className="mb-8 rounded-md bg-warning-bg px-3 py-2 text-base text-warning-fg">
            Draft, not published. The highlighted facts are still to be confirmed.
          </p>
        )}
        <h1 className="text-2xl leading-tight font-semibold tracking-[-0.035em]">{page.title}</h1>
        {/* Prose to read, so 17px on a measure of about 70 characters, like a doc. */}
        <div className="mt-6 space-y-4 text-lg text-foreground/90">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: Anchor,
              h2: ({ children }) => <h2 className="pt-6 text-xl font-semibold text-foreground">{children}</h2>,
              ul: ({ children }) => <ul className="list-disc space-y-2 pl-6">{children}</ul>,
              ol: ({ children }) => <ol className="list-decimal space-y-3 pl-6">{children}</ol>,
              code: ({ children }) => <code className="rounded bg-muted px-1 font-mono text-[0.9em]">{children}</code>,
            }}
          >
            {marked(withoutFrontMatter(TEXT[slug]))}
          </ReactMarkdown>
        </div>
      </main>
      <footer className="mx-auto max-w-2xl border-t px-4 py-8 text-sm text-muted-foreground sm:px-6">
        <LegalLinks className="sm:justify-start" />
      </footer>
    </div>
  );
}

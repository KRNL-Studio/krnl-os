import { lazy, Suspense } from 'react';
import { cn } from '@/lib/utils';

// The markdown parser is ~40 KB gzipped, so it loads only when a message needs it.
const MarkdownRich = lazy(() => import('./MarkdownRich').then((m) => ({ default: m.MarkdownRich })));

const MENTION = /<@([a-z0-9]{10,64})>/g;
// Anything markdown could turn into something other than the same text.
const RICH = /[*_`~#>[\]()|!\\<&\n]|:\/\/|www\.|^\s*([-+]|\d+[.)])\s|^\s{4}/;
const MENTION_NAMES = (s: string, names: Record<string, string>) => {
  const out: (string | { id: string; name: string })[] = [];
  let last = 0;
  for (const m of s.matchAll(MENTION)) {
    out.push(s.slice(last, m.index), { id: m[1], name: names[m[1]] ?? 'someone' });
    last = m.index + m[0].length;
  }
  out.push(s.slice(last));
  return out;
};

/** Markdown with @mentions. Plain one-liners render directly; the rest wait for the parser. */
export function Markdown({ body, names = {}, className }: { body: string; names?: Record<string, string>; className?: string }) {
  const stripped = body.replace(MENTION, '');
  if (!RICH.test(stripped)) {
    return (
      <div className={cn('prose-chat', className)}>
        <p>
          {MENTION_NAMES(body, names).map((part, i) =>
            typeof part === 'string' ? (
              part
            ) : (
              <span key={i} className="rounded-xs bg-fill-selected px-1 font-medium text-foreground">
                @{part.name}
              </span>
            ),
          )}
        </p>
      </div>
    );
  }
  return (
    <Suspense fallback={<div className={cn('prose-chat', className)}><p className="whitespace-pre-wrap">{body.replace(MENTION, (_, id: string) => `@${names[id] ?? 'someone'}`)}</p></div>}>
      <MarkdownRich body={body} names={names} className={className} />
    </Suspense>
  );
}

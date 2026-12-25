import { duration } from '@/lib/dates';
import { useQuery } from 'convex/react';
import { ExternalLink } from 'lucide-react';
import { pictureAt } from '@/lib/pictures';
import { cn } from '@/lib/utils';
import { Hint } from '@/components/Hint';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Ago } from '@/lib/Ago';

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** Where an issue was pinned in dev mode, its screenshots and what led up to it. Nothing for other issues. */
export function IssuePins({ issueId }: { issueId: Id<'issues'> }) {
  const data = useQuery(api.devmode.issuePins, { issueId });
  if (!data || (!data.pins.length && !data.shots.length)) return null;
  // A phone's page shot is tall: on a wide screen it stands beside the element at the same height, and
  // on a narrow one it gets more height, rather than being squeezed into 16:10.
  const first = data.pins[0]?.page.viewport;
  const tall = !!first && first.h > first.w;
  return (
    <section className="mt-8" aria-label="Pinned in dev mode">
      <h2 className="mb-3 type-section">Pinned in dev mode</h2>
      {data.shots.length > 0 && (
        <div
          className={cn(
            'mb-4 grid gap-3',
            tall ? 'grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-1 sm:grid-cols-2',
          )}
        >
          {[...data.shots]
            .sort((a, b) => (a.role === b.role ? 0 : a.role === 'element' ? -1 : 1))
            .map((s) => (
              <figure key={s.url} className="min-w-0">
                <Hint label="Open full size">
                  <a
                    href={s.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(
                      'flex items-center justify-center overflow-hidden rounded-lg border bg-raised',
                      !tall
                        ? 'aspect-[16/10]'
                        : s.role === 'page'
                          ? 'h-96 sm:h-80'
                          : 'aspect-[16/10] sm:aspect-auto sm:h-80',
                    )}
                    style={tall && s.role === 'page' ? { aspectRatio: `${first.w} / ${first.h}` } : undefined}
                  >
                    <img
                      src={pictureAt(s.url, 640, 400)}
                      alt={s.role === 'element' ? 'Screenshot of the pinned element' : 'Screenshot of the page'}
                      loading="lazy"
                      className="max-h-full max-w-full object-contain"
                    />
                  </a>
                </Hint>
                <figcaption className="mt-1 text-xs text-subtle-foreground">
                  {s.role === 'element' ? 'The element' : 'The page'}
                </figcaption>
              </figure>
            ))}
        </div>
      )}
      {data.pins.map((p) => {
        const { console: logs, network, steps } = p.evidence;
        const v = p.page.viewport;
        return (
          <div key={p._id} className="space-y-3">
            <dl className="grid grid-cols-[88px_1fr] gap-x-2 gap-y-1.5 text-base">
              <dt className="text-xs leading-5 text-subtle-foreground">Element</dt>
              <dd className="min-w-0">
                <code className="rounded-xs bg-raised px-1.5 py-0.5 font-mono text-xs break-all">{p.label}</code>
              </dd>
              <dt className="text-xs leading-5 text-subtle-foreground">Page</dt>
              <dd className="min-w-0">
                <a
                  href={p.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex max-w-full items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
                >
                  <span className="truncate">{p.page.title || p.route}</span>
                  <ExternalLink className="size-3.5 shrink-0 text-faint-foreground" aria-hidden />
                </a>
                <span className="text-xs text-subtle-foreground">
                  {' '}
                  {p.page.title ? p.route : ''}
                  {p.page.title?.includes(p.site) ? '' : ` on ${p.site}`}
                </span>
              </dd>
              <dt className="text-xs leading-5 text-subtle-foreground">Screen</dt>
              <dd className="text-sm">
                {v.w}×{v.h} at {v.dpr}x{p.page.theme ? `, ${p.page.theme}` : ''} · {p.browser}
                {p.build ? ` · build ${p.build}` : ''}
              </dd>
              <dt className="text-xs leading-5 text-subtle-foreground">Pinned</dt>
              <dd className="text-sm">
                by {p.by} · <Ago at={p.at} />
              </dd>
            </dl>
            {(logs.length > 0 || network.length > 0 || steps.length > 0) && (
              <details className="rounded-lg bg-raised px-3 py-2 text-sm">
                <summary className="cursor-default font-medium select-none">
                  What led up to it:{' '}
                  {[
                    count(steps.length, 'step'),
                    count(network.length, 'request'),
                    count(logs.length, 'console message'),
                  ]
                    .filter((c) => !c.startsWith('0 '))
                    .join(', ')}
                </summary>
                {steps.length > 0 && (
                  <ol className="mt-2 list-decimal space-y-0.5 pl-5">
                    {steps.map((s, i) => (
                      <li key={i}>
                        <span className="text-subtle-foreground">{s.kind}</span> {s.label}
                      </li>
                    ))}
                  </ol>
                )}
                {network.length > 0 && (
                  <ul className="mt-2 space-y-0.5 font-mono text-xs">
                    {network.map((r, i) => (
                      <li key={i} className={r.status >= 400 || r.status === 0 ? 'text-danger-fg' : undefined}>
                        {r.method} {r.url} · {r.status || 'failed'} · {duration(r.ms, 'ms')}
                      </li>
                    ))}
                  </ul>
                )}
                {logs.length > 0 && (
                  <ul className="mt-2 space-y-0.5 font-mono text-xs">
                    {logs.map((c, i) => (
                      <li key={i} className={c.level === 'error' ? 'text-danger-fg' : undefined}>
                        {c.level}: {c.text}
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            )}
          </div>
        );
      })}
    </section>
  );
}

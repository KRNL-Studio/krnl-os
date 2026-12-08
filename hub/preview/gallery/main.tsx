import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { Monitor, Moon, Sun } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SegmentedControl } from '@/components/ui/segmented';
import { Logo } from '@/shell/Logo';
import { cn } from '@/lib/utils';
import { GALLERY } from './registry';

/*
 * The primitives gallery (docs/design/kernel-ui-spec.md 8, wave 2.0): every primitive in its states, on the real
 * tokens, with no backend. `npm run preview:design`, then open /preview/gallery/. `?theme=dark` or `?theme=light`
 * pins the theme for a screenshot, and `?only=list-row` shows one entry.
 */
type Theme = 'system' | 'light' | 'dark';

const params = new URLSearchParams(window.location.search);
const only = params.get('only');
const pinned = params.get('theme');

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(pinned === 'dark' || pinned === 'light' ? pinned : 'system');
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && media.matches));
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme];
}

function Gallery() {
  const [theme, setTheme] = useTheme();
  const entries = only ? GALLERY.filter((e) => e.id === only) : GALLERY;
  return (
    <div className="flex min-h-dvh bg-sidebar text-foreground">
      <nav aria-label="Primitives" className="sticky top-0 flex h-dvh w-60 shrink-0 flex-col gap-0.5 overflow-y-auto px-2 py-4 select-none max-md:hidden">
        <div className="mb-3 flex h-7 items-center gap-2 px-2">
          <Logo className="size-5" />
          <span className="text-sm font-medium">Primitives</span>
        </div>
        {GALLERY.map((e) => (
          <a
            key={e.id}
            href={`#${e.id}`}
            className={cn('flex h-7 items-center justify-between rounded-md px-2 text-sm text-muted-foreground hover:bg-fill-hover hover:text-foreground')}
          >
            <span className="truncate">{e.name}</span>
            {e.stub && <span className="text-2xs text-faint-foreground">stub</span>}
          </a>
        ))}
      </nav>
      <main className="min-w-0 flex-1 p-2 md:pl-0">
        <div className="min-h-full rounded-2xl bg-background shadow-panel">
          <header className="sticky top-0 z-10 flex h-11 items-center justify-between rounded-t-2xl bg-background px-6 max-md:px-4">
            <h1 className="text-sm font-medium">KRNL OS primitives</h1>
            <SegmentedControl
              aria-label="Theme"
              iconOnly
              value={theme}
              onValueChange={setTheme}
              items={[
                { value: 'system', label: 'System', icon: Monitor },
                { value: 'light', label: 'Light', icon: Sun },
                { value: 'dark', label: 'Dark', icon: Moon },
              ]}
            />
          </header>
          <div className="mx-auto flex max-w-240 flex-col gap-12 px-6 pt-6 pb-16 max-md:px-4">
            {entries.map((e) => (
              <section key={e.id} id={e.id} data-gallery={e.id} className="scroll-mt-14">
                <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 className="type-section">{e.name}</h2>
                  <span className="truncate font-mono text-xs text-subtle-foreground max-md:order-last max-md:basis-full">{e.source}</span>
                  <span className="ml-auto shrink-0 text-xs text-subtle-foreground">
                    {e.owner}
                    {e.stub ? ' · stub' : ''}
                  </span>
                </div>
                {e.render()}
              </section>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <TooltipProvider>
      <Gallery />
    </TooltipProvider>
  </MemoryRouter>,
);

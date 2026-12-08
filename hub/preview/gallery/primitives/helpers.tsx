import { KbdKeys } from '@/components/ui/kbd';
import { looksLikeId } from '@/lib/ids';
import { SHORTCUT_GROUPS, shortcutsIn } from '@/lib/shortcuts';
import { localityOf } from '@/shell/locality';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

/** Ids a link might carry: two that pass the shape check and three that render Not found with no call. */
const IDS = [
  'k57a9wq1d3m8x2c4v6b0n5j7h9g1f3e2',
  'jd7f2k9m4n6p8q0r2s4t6v8w0x2y4z6a',
  'not-an-id',
  'K57A9WQ1D3M8X2C4V6B0N5J7H9G1F3E2',
  'k57a9wq1d3m8x2c4v6b0n5j7h9g1f3eu',
];

/**
 * The helpers a screen agent imports that draw nothing themselves (docs/design/kernel-ui-spec.md 8, the wave 3 gate
 * list): the shortcut list every Hint, menu and the palette read, the id shape check and the locality of a home.
 */
export const helpers: GalleryEntry = {
  id: 'helpers',
  name: 'Shortcuts, looksLikeId, useLocality',
  source: 'lib/shortcuts.ts, lib/ids.ts, shell/locality.ts',
  owner: '2f, 2a',
  render: () => (
    <>
      {SHORTCUT_GROUPS.map((group) => (
        <Specimen key={group} label={group}>
          <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
            {shortcutsIn(group).map((s) => (
              <div key={s.id} className="contents">
                <span className="truncate text-sm text-muted-foreground">
                  {s.label} <span className="font-mono text-xs text-subtle-foreground">{s.id}</span>
                </span>
                <KbdKeys keys={s.keys} />
              </div>
            ))}
          </div>
        </Specimen>
      ))}
      <Specimen label="looksLikeId">
        <div className="grid w-full gap-1">
          {IDS.map((id) => (
            <span key={id} className="flex min-w-0 items-center gap-2 text-xs">
              <span className="w-16 shrink-0 text-subtle-foreground">{looksLikeId(id) ? 'id' : 'Not found'}</span>
              <span className="truncate font-mono text-muted-foreground">{id}</span>
            </span>
          ))}
        </div>
      </Specimen>
      <Specimen label="useLocality">
        <span className="text-sm text-muted-foreground">
          This page: <span className="font-mono text-foreground">{localityOf(undefined)}</span>. The Local home in the
          desktop window reads <span className="font-mono text-foreground">local</span>
        </span>
      </Specimen>
    </>
  ),
};

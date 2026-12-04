import type { ReactNode } from 'react';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { ColdStart } from '@/components/texture/ColdStart';
import { TextureField } from '@/components/texture/TextureField';
import { List, ListRow } from '@/components/ui/list-row';
import { Avatar } from '@/shell/Avatar';
import type { Texture } from '@/lib/texture';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const params = new URLSearchParams(window.location.search);
/** `?texture=grain` or `?still=1` pin the field for a screenshot. */
const pinned = params.get('texture');
const forced: Texture | undefined = pinned === 'none' || pinned === 'dither' || pinned === 'grain' ? pinned : undefined;
const still = params.get('still') === '1';

export const agentGlyph: GalleryEntry = {
  id: 'agent-glyph',
  name: 'AgentGlyph',
  source: 'components/texture/AgentGlyph.tsx',
  owner: '2g',
  render: () => (
    <div className="flex flex-col">
      <Specimen label="states">
        {(['running', 'waiting', 'done', 'failed'] as const).map((s) => (
          <span key={s} className="inline-flex items-center gap-2 pr-4 text-xs text-subtle-foreground">
            <AgentGlyph state={s} /> {s}
          </span>
        ))}
      </Specimen>
      <Specimen label="chat typing line">
        <span className="inline-flex items-center gap-2 text-xs text-subtle-foreground">
          <AgentGlyph state="running" label="Claude is working" /> Claude is working
        </span>
      </Specimen>
      <Specimen label="close up" className="gap-6">
        {(['running', 'waiting', 'failed'] as const).map((s) => (
          <AgentGlyph key={s} state={s} className="size-14" />
        ))}
      </Specimen>
    </div>
  ),
};

/** A home-sized panel: the Inbox with its 120 px greeting band over the list. */
function HomePanel({ texture }: { texture?: Texture }) {
  return (
    <div data-texture-home className="relative h-140 overflow-hidden rounded-xl bg-background shadow-panel">
      <div className="flex h-11 items-center px-6 text-sm font-medium">Inbox</div>
      <div className="relative h-30">
        <TextureField surface="band" texture={texture} still={still} className="absolute inset-0" />
        <p className="relative z-1 flex h-full items-end px-6 pb-4 text-md font-medium text-muted-foreground">Good evening, Maya</p>
      </div>
      <List aria-label="Inbox" density="two-line" className="relative z-1 px-3">
        <ListRow
          waiting
          lead={[<Avatar name="Claude" agent size="md" />]}
          title="Claude asked you about LAU-12"
          secondary="LAU-12 · Website relaunch"
          trailing={['4m']}
        />
        <ListRow
          lead={[<Avatar name="Claude" agent size="md" />]}
          title="Wiring the import to the new endpoint"
          secondary={
            <span className="inline-flex items-center gap-1.5">
              <AgentGlyph state="running" /> LAU-9 · Website relaunch
            </span>
          }
          trailing={['now']}
        />
        <ListRow lead={[<Avatar name="Grace Hopper" size="md" />]} title="Grace commented on LAU-7" secondary="LAU-7 · Website relaunch" trailing={['1h']} />
      </List>
    </div>
  );
}

/** The empty Inbox: the 200 px band is the empty state. */
function EmptyHome({ texture }: { texture?: Texture }) {
  return (
    <div className="relative h-100 overflow-hidden rounded-xl bg-background shadow-panel">
      <div className="flex h-11 items-center px-6 text-sm font-medium">Inbox</div>
      <div className="relative h-50">
        <TextureField surface="band" texture={texture} still={still} className="absolute inset-0" />
        <div className="relative z-1 flex h-full flex-col justify-end px-6 pb-4">
          <p className="text-xl font-semibold">Good evening, Maya</p>
          <p className="mt-1 text-sm text-muted-foreground">Nothing needs you</p>
        </div>
      </div>
    </div>
  );
}

/** The chrome ground of first run, with the form clear in the middle. */
function ChromeSurface({ texture }: { texture?: Texture }) {
  return (
    <div className="relative flex h-150 items-center justify-center overflow-hidden rounded-xl bg-sidebar">
      <TextureField surface="chrome" texture={texture} still={still} className="absolute inset-0" />
      <div className="relative z-1 flex w-80 flex-col gap-3 rounded-xl border border-border bg-background p-6">
        <p className="text-md font-medium">Welcome to KRNL OS</p>
        <p className="text-sm text-muted-foreground">Name your workspace to begin.</p>
        <div className="h-8 rounded-md border border-border" />
      </div>
    </div>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="text-xs text-subtle-foreground">{label}</figcaption>
      {children}
    </figure>
  );
}

export const textureField: GalleryEntry = {
  id: 'texture-field',
  name: 'TextureField',
  source: 'components/texture/TextureField.tsx',
  owner: '2g',
  render: () => (
    <div className="flex flex-col gap-8">
      <Labelled label={`Home, ${forced ?? 'your setting'}`}>
        <HomePanel texture={forced} />
      </Labelled>
      <Labelled label="Home, empty">
        <EmptyHome texture={forced} />
      </Labelled>
      <Labelled label="Grain">
        <EmptyHome texture="grain" />
      </Labelled>
      <Labelled label="First run, chrome">
        <ChromeSurface texture={forced} />
      </Labelled>
    </div>
  ),
};

export const coldStart: GalleryEntry = {
  id: 'cold-start',
  name: 'ColdStart',
  source: 'components/texture/ColdStart.tsx',
  owner: '2g',
  render: () => (
    <div className="h-120 overflow-hidden rounded-xl">
      <ColdStart className="h-full" />
    </div>
  ),
};

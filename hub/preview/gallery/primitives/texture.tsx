import { AgentGlyph } from '@/components/texture/AgentGlyph';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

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

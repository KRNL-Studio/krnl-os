import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { TextureField } from '@/components/texture/TextureField';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

export const agentGlyph: GalleryEntry = {
  id: 'agent-glyph',
  name: 'AgentGlyph',
  source: 'components/texture/AgentGlyph.tsx',
  owner: '2g',
  stub: true,
  render: () => (
    <Specimen label="states">
      {(['running', 'waiting', 'done', 'failed'] as const).map((s) => (
        <span key={s} className="inline-flex items-center gap-2 pr-4 text-xs text-subtle-foreground">
          <AgentGlyph state={s} /> {s}
        </span>
      ))}
    </Specimen>
  ),
};

export const textureField: GalleryEntry = {
  id: 'texture-field',
  name: 'TextureField',
  source: 'components/texture/TextureField.tsx',
  owner: '2g',
  stub: true,
  render: () => (
    <div className="relative h-30 overflow-hidden rounded-lg border border-border">
      <TextureField surface="band" className="absolute inset-0" />
      <p className="relative p-4 text-xs text-subtle-foreground">The field draws from wave 2g.</p>
    </div>
  ),
};

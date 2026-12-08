// @vitest-environment happy-dom
// The gate before a screen agent starts (docs/design/kernel-ui-spec.md 8): every name on the list is exported from
// its module, and the primitives gallery shows each one, with no entry left marked as a wave 2.0 stub.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = join(import.meta.dirname, '..');

/** Each gate name and the module a screen imports it from. */
const GATE: [name: string, module: string][] = [
  ['PageHeader', 'src/shell/PageHeader.tsx'],
  ['PageBody', 'src/shell/PageHeader.tsx'],
  ['PageSection', 'src/shell/PageHeader.tsx'],
  ['ListRow', 'src/components/ui/list-row.tsx'],
  ['List', 'src/components/ui/list-row.tsx'],
  ['ListGroup', 'src/components/ui/list-row.tsx'],
  ['ContextMenu', 'src/components/ui/context-menu.tsx'],
  ['SelectionBar', 'src/components/SelectionBar.tsx'],
  ['QueryState', 'src/shell/QueryState.tsx'],
  ['Skeleton', 'src/components/ui/skeleton.tsx'],
  ['ListSkeleton', 'src/components/ui/skeleton.tsx'],
  ['PageSkeleton', 'src/components/ui/skeleton.tsx'],
  ['Empty', 'src/components/ui/empty.tsx'],
  ['Hint', 'src/components/Hint.tsx'],
  ['Kbd', 'src/components/ui/kbd.tsx'],
  ['SegmentedControl', 'src/components/ui/segmented.tsx'],
  ['FilterChip', 'src/components/ui/filter-chip.tsx'],
  ['FilterButton', 'src/components/ui/toolbar.tsx'],
  ['DisplayButton', 'src/components/ui/toolbar.tsx'],
  ['NotFound', 'src/shell/NotFound.tsx'],
  ['useLocality', 'src/shell/locality.ts'],
  ['markColour', 'src/shell/projectColour.ts'],
  ['looksLikeId', 'src/lib/ids.ts'],
  ['SHORTCUTS', 'src/lib/shortcuts.ts'],
  ['TextureField', 'src/components/texture/TextureField.tsx'],
  ['AgentGlyph', 'src/components/texture/AgentGlyph.tsx'],
];

/** Names the gallery shows through a wrapper rather than by name: the Toolbar draws FilterButton and DisplayButton. */
const SHOWN_AS: Record<string, string> = {
  FilterButton: 'Toolbar',
  DisplayButton: 'Toolbar',
  useLocality: 'localityOf',
  SHORTCUTS: 'shortcutsIn',
};

const galleryDir = join(ROOT, 'preview/gallery/primitives');
const gallery = readdirSync(galleryDir)
  .map((f) => readFileSync(join(galleryDir, f), 'utf8'))
  .join('\n');

describe('wave 3 gate', () => {
  test.each(GATE)('%s is exported from %s', async (name, module) => {
    const mod = (await import(join(ROOT, module))) as Record<string, unknown>;
    expect(mod[name], `${name} in ${module}`).toBeDefined();
  });

  test.each(GATE)('%s is shown in the gallery', (name) => {
    expect(gallery).toMatch(new RegExp(`\\b${SHOWN_AS[name] ?? name}\\b`));
  });

  test('no gallery entry is still a wave 2.0 stub', () => {
    expect(gallery).not.toMatch(/stub:\s*true/);
  });

  test('every gallery entry is registered', () => {
    const registry = readFileSync(join(ROOT, 'preview/gallery/registry.ts'), 'utf8');
    for (const [, id] of gallery.matchAll(/export const (\w+): GalleryEntry/g))
      expect(registry).toMatch(new RegExp(`\\n  ${id},`));
  });
});

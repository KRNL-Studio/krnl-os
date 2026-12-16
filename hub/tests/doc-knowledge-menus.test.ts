// On a phone the Knowledge header had the sidebar button and four controls, leaving the name about 130 px. Import
// moves into the New menu there, so the "⋯" goes and the header holds three.
import { describe, expect, test } from 'vitest';
import type { MenuItemSpec } from '../src/components/ui/context-menu';
import { knowledgeMenus } from '../src/docs/knowledgeMenus';

const page = { id: 'page', label: 'Page', onSelect: () => {} } as MenuItemSpec;
const importer = { id: 'import', label: 'Import Markdown or JSON', onSelect: () => {} } as MenuItemSpec;

describe('the Knowledge header menus', () => {
  test('on a phone Import is the last item of New, after a line, and there is no "⋯"', () => {
    expect(knowledgeMenus([page], [importer], true)).toEqual({ newItems: [page, { separator: true }, importer], more: undefined });
  });

  test('on a wider screen Import stays in the "⋯"', () => {
    expect(knowledgeMenus([page], [importer], false)).toEqual({ newItems: [page], more: [importer] });
  });

  test('someone who cannot import gets neither', () => {
    expect(knowledgeMenus([page], [], true)).toEqual({ newItems: [page], more: undefined });
    expect(knowledgeMenus([page], [], false)).toEqual({ newItems: [page], more: undefined });
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { Property } from '../../shared/databases';
import { noGroupProperty } from './NoGroupProperty';

const prop = (id: string, type: Property['type'], name = id) => ({ id, name, type }) as Property;

describe('a board with nothing to group by', () => {
  it('offers to group by the first property that can make columns', () => {
    const change = vi.fn();
    const setup = noGroupProperty({
      properties: [prop('title', 'title', 'Name'), prop('owner', 'person', 'Owner'), prop('stage', 'status', 'Stage')],
      config: { sorts: [] },
      editable: true,
      configurable: true,
      change,
    });
    expect(setup.action?.label).toBe('Group by Stage');
    setup.action?.onClick?.();
    expect(change).toHaveBeenCalledWith({ sorts: [], groupBy: 'stage' });
  });

  it('offers to add a property when none can make columns', () => {
    const addProperty = vi.fn();
    const setup = noGroupProperty({
      properties: [prop('title', 'title')],
      config: {},
      editable: true,
      configurable: true,
      change: vi.fn(),
      addProperty,
    });
    expect(setup.action?.label).toBe('Add a property');
    setup.action?.onClick?.();
    expect(addProperty).toHaveBeenCalled();
  });

  it('offers nothing to someone who cannot edit', () => {
    for (const properties of [[prop('stage', 'status')], [prop('title', 'title')]])
      expect(
        noGroupProperty({
          properties,
          config: {},
          editable: false,
          configurable: false,
          change: vi.fn(),
          addProperty: vi.fn(),
        }).action,
      ).toBeUndefined();
  });

  // A linked view in a document that cannot be edited keeps its settings, so it offers no grouping that would do nothing.
  it('offers no grouping where the view settings cannot change', () => {
    const setup = noGroupProperty({
      properties: [prop('stage', 'status')],
      config: {},
      editable: true,
      configurable: false,
      change: vi.fn(),
    });
    expect(setup.action).toBeUndefined();
  });
});

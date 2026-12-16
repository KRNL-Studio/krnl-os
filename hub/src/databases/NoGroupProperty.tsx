import { Kanban, Plus } from 'lucide-react';
import type { Property, ViewConfig } from '../../shared/databases';
import { Empty, type EmptyAction } from '@/components/ui/empty';

/** The property types a board can make columns from. */
export const BOARD_GROUPS = ['status', 'select', 'person'] as const;

type Setup = {
  properties: Property[];
  config: ViewConfig;
  /** Rows can be edited: a property can be added. */
  editable: boolean;
  /** The view's settings can change: it can be grouped. */
  configurable: boolean;
  change: (config: ViewConfig) => void;
  addProperty?: () => void;
};

/**
 * What a board with nothing to group by says, and its one action (spec 3.14). It offers the first property that
 * can make columns, status before select before person, and when there is none it offers to add one.
 */
export function noGroupProperty({ properties, config, editable, configurable, change, addProperty }: Setup): {
  line: string;
  action?: EmptyAction;
} {
  const candidate = BOARD_GROUPS.map((type) => properties.find((p) => p.type === type)).find(Boolean);
  if (candidate)
    return {
      line: 'Choose a status, select or person property to make the board’s columns',
      action: configurable
        ? {
            label: `Group by ${candidate.name}`,
            icon: Kanban,
            onClick: () => change({ ...config, groupBy: candidate.id }),
          }
        : undefined,
    };
  return {
    line: 'This board needs a status, select or person property for its columns',
    action: editable && addProperty ? { label: 'Add a property', icon: Plus, onClick: addProperty } : undefined,
  };
}

export function NoGroupProperty(props: Setup) {
  const { line, action } = noGroupProperty(props);
  return <Empty texture={false} line={line} action={action} />;
}

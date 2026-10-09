import type { Property, ViewConfig, ViewRequest, ViewType } from './databases';
import { calendarDays } from './databaseViews';
import { timelineWindow } from './databaseTimeline';

export function requestForView(
  properties: Property[],
  type: ViewType,
  config: ViewConfig,
  anchor: string,
  search = '',
): ViewRequest {
  const property =
    properties.find((p) => p.id === config.settings?.dateProperty && p.type === 'date') ??
    properties.find((p) => p.type === 'date');
  const days =
    type === 'timeline' ? timelineWindow(anchor) : calendarDays(anchor, config.settings?.calendarMode ?? 'month');
  return {
    filters: config.filters,
    sorts: config.sorts,
    groupBy: config.groupBy,
    totals: config.totals,
    nested: type === 'table' || type === 'list',
    ...(search ? { search } : {}),
    ...(['calendar', 'timeline'].includes(type) && property
      ? {
          dateRange: {
            propertyId: property.id,
            ...(type === 'timeline' ? { endPropertyId: config.settings?.endDateProperty } : {}),
            start: days[0],
            end: days[days.length - 1],
          },
        }
      : {}),
  };
}

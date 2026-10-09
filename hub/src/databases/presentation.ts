import { format } from 'date-fns';
import { displayValue, resultType, type CellValue, type Property } from '../../shared/databases';

export function presentValue(value: CellValue | undefined, property?: Property): string {
  if (property && ['created_time', 'edited_time'].includes(property.type) && typeof value === 'number')
    return format(new Date(value), 'd MMM yyyy, HH:mm');
  if (property && resultType(property) === 'date' && value && typeof value === 'object' && !Array.isArray(value)) {
    const date = (text: string) => {
      const day = new Date(text.includes('T') ? text : `${text}T00:00:00`);
      if (Number.isNaN(day.getTime())) return text;
      return format(
        day,
        `${day.getFullYear() === new Date().getFullYear() ? 'd MMM' : 'd MMM yyyy'}${text.includes('T') ? ', HH:mm' : ''}`,
      );
    };
    return `${date(value.start)}${value.end ? ` → ${date(value.end)}` : ''}`;
  }
  if (property && resultType(property) === 'number' && typeof value === 'number') {
    if (property.type === 'number' || property.settings?.format)
      return displayValue(value, { ...property, type: 'number' });
    return value.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  return displayValue(value, property);
}

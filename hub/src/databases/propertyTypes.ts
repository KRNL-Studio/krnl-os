import type { ComponentType } from 'react';
import type { Locality } from '@/shell/locality';
import {
  Binary,
  Calendar,
  CaseSensitive,
  CircleDashed,
  CircleDot,
  Clock,
  Fingerprint,
  Globe,
  Hash,
  Link2,
  ListChecks,
  Mail,
  Paperclip,
  Phone,
  Sigma,
  SquareCheck,
  Type,
  UserRound,
  Users,
  type LucideProps,
} from 'lucide-react';
import type { PropertyType } from '../../shared/databases';

/* One place for each type's label, icon and hint, used by the property editor, table headers and row pages. */
export type TypeMeta = { label: string; hint: string; icon: ComponentType<LucideProps>; group: 'Basic' | 'Advanced' };
export const typeMeta: Partial<Record<PropertyType, TypeMeta>> = {
  text: { label: 'Text', hint: 'Free text, one line or long', icon: Type, group: 'Basic' },
  number: { label: 'Number', hint: 'Whole numbers or decimals', icon: Hash, group: 'Basic' },
  select: { label: 'Select', hint: 'Pick one option from a list', icon: CircleDot, group: 'Basic' },
  multi_select: { label: 'Multi-select', hint: 'Pick several options', icon: ListChecks, group: 'Basic' },
  status: { label: 'Status', hint: 'To do, In progress or Done', icon: CircleDashed, group: 'Basic' },
  date: { label: 'Date', hint: 'A day, with optional time', icon: Calendar, group: 'Basic' },
  checkbox: { label: 'Checkbox', hint: 'On or off', icon: SquareCheck, group: 'Basic' },
  person: { label: 'Person', hint: 'A person or agent in KRNL OS', icon: UserRound, group: 'Basic' },
  url: { label: 'URL', hint: 'Web address, opens in a tab', icon: Globe, group: 'Basic' },
  email: { label: 'Email', hint: 'Address, opens a new message', icon: Mail, group: 'Basic' },
  phone: { label: 'Phone', hint: 'Number with a tel link', icon: Phone, group: 'Basic' },
  relation: { label: 'Relation', hint: 'Link rows from another database', icon: Link2, group: 'Advanced' },
  rollup: { label: 'Rollup', hint: 'Sum, count or average of a relation', icon: Sigma, group: 'Advanced' },
  formula: { label: 'Formula', hint: 'Calculated from other properties', icon: Binary, group: 'Advanced' },
  files: { label: 'Files', hint: 'Attach uploads to each row', icon: Paperclip, group: 'Advanced' },
  created_time: { label: 'Created time', hint: 'Set once when the row is made', icon: Clock, group: 'Advanced' },
  edited_time: { label: 'Last edited time', hint: 'Updates on every change', icon: Clock, group: 'Advanced' },
  created_by: { label: 'Created by', hint: 'Who made the row', icon: Users, group: 'Advanced' },
  edited_by: { label: 'Last edited by', hint: 'Who changed the row last', icon: Users, group: 'Advanced' },
  unique_id: { label: 'ID', hint: 'Automatic number with a prefix', icon: Fingerprint, group: 'Advanced' },
};
/** The type's hint. A Local home has one person, so a Person property there names you or an agent. */
export const typeHint = (type: PropertyType, locality: Locality) =>
  type === 'person' && locality === 'local' ? 'You or an agent' : (typeMeta[type]?.hint ?? '');
export const typeLabel = (type: PropertyType) => typeMeta[type]?.label ?? (type === 'title' ? 'Title' : type);

/** The type's icon. It is decorative: the property's name always sits beside it. */
export const propertyIcon = (type: PropertyType): ComponentType<LucideProps> =>
  type === 'title' ? CaseSensitive : (typeMeta[type]?.icon ?? Type);

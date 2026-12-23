import { createElement } from 'react';
import { propertyIcon } from './propertyTypes';
import type { PropertyType } from '../../shared/databases';

/** A property type's icon. It is decorative: the property's name always sits beside it. */
export function PropertyIcon({ type, className }: { type: PropertyType; className?: string }) {
  return createElement(propertyIcon(type), { 'aria-hidden': true, className });
}

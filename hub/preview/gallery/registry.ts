import type { GalleryEntry } from './entry';
import { avatar } from './primitives/avatar';
import { button } from './primitives/button';
import { command } from './primitives/command';
import { fields, filterChip, segmented, toolbar } from './primitives/controls';
import { helpers } from './primitives/helpers';
import { hint } from './primitives/hint';
import { glyphs, listRow } from './primitives/list-row';
import { menu } from './primitives/menu';
import { contextMenu, selectionBar } from './primitives/selection';
import { notFound, pageHeader, projectColour } from './primitives/shell';
import { empty, queryState, skeleton } from './primitives/states';
import { agentGlyph, coldStart, textureField } from './primitives/texture';

/**
 * The one registration: every primitive in the order the spec lists them (docs/design/kernel-ui-spec.md 3). A new
 * primitive adds its file under primitives/ and one line here.
 */
export const GALLERY: GalleryEntry[] = [
  listRow,
  glyphs,
  contextMenu,
  selectionBar,
  pageHeader,
  toolbar,
  filterChip,
  segmented,
  fields,
  button,
  menu,
  command,
  hint,
  skeleton,
  queryState,
  empty,
  avatar,
  notFound,
  projectColour,
  agentGlyph,
  textureField,
  coldStart,
  helpers,
];

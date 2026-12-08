import type { ReactNode } from 'react';

/** One primitive in the gallery: what it is called, where it lives, and its states side by side. */
export type GalleryEntry = {
  id: string;
  name: string;
  /** The source file, under hub/src. */
  source: string;
  /** Who owns it in the overhaul (docs/design/kernel-ui-spec.md 8). */
  owner: string;
  /** True while the file is a wave 2.0 stub. */
  stub?: boolean;
  render: () => ReactNode;
};

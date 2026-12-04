import type { CSSProperties } from 'react';

/**
 * The texture field (docs/design/kernel-ui-spec.md 5): broken fingerprint ridges in 3 px cells, on the Inbox band,
 * full-panel empties, first run and cold start only.
 *
 * Contract from wave 2.0: the props are final, the drawing is wave 2g's. Until then it draws nothing, so a screen
 * can place it today and gain the texture when 2g lands.
 */
export type TextureSurface = 'band' | 'empty' | 'chrome' | 'cold';

export type TextureFieldProps = {
  /** Which composition and mask to use (5.2). */
  surface: TextureSurface;
  /** For 'empty': the y, in CSS px from the field's top, where the Empty line sits; the field fades out 160 px above. */
  clearFrom?: number;
  className?: string;
  style?: CSSProperties;
};

export function TextureField({ surface, className, style }: TextureFieldProps) {
  return (
    <div
      data-texture-field={surface}
      role="presentation"
      aria-hidden
      className={className}
      style={{ pointerEvents: 'none', ...style }}
    />
  );
}

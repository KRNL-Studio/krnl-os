/** The room left between the panel and the block after it: the panel's 8 px offset, then 8 px of air. */
export const PANEL_GAP = 16;

/**
 * The style that moves the blocks after `blockId` down by the panel's height, so the panel sits in that room
 * instead of over them (F43). A style rule rather than a style on the block: ProseMirror owns the block's element.
 */
export function roomBelow(blockId: string, height: number) {
  // Block ids are UUIDs; anything else is not written into a style rule.
  if (!height || !/^[A-Za-z0-9_-]+$/.test(blockId)) return '';
  return `.document-editor .bn-block-outer[data-id="${blockId}"] { margin-bottom: ${Math.ceil(height) + PANEL_GAP}px; }`;
}

/** Only a web address can be shown or played from a link; anything else (`javascript:`, `data:`) is refused. */
export const WEB_LINK = /^https?:\/\/\S+$/i;

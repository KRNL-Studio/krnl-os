/* What the home page may say today. Each line is a promise that waits for the product. Turn one on in the release that makes it
   true: the page is complete either way. tests/landing.test.ts renders both. */

export type Live = {
  /** The 14 day trial starts without a card, and a workspace pauses when it ends. On since KRNL_CLOUD_TRIAL is open (docs/cloud.md). */
  noCardTrial: boolean;
  /** The app has a screen that sets each connected AI to Allow, Ask me or Off for what it does (Your AIs, docs/remote-mcp.md). */
  aiPermissions: boolean;
  /** About me and Decisions: what one AI is told, the next one reads. */
  sharedMemory: boolean;
  /** One project can be shared to view, comment or edit, and Solo has guests. */
  projectSharing: boolean;
};

export const LIVE: Live = {
  noCardTrial: true,
  aiPermissions: true,
  sharedMemory: true,
  projectSharing: true,
};

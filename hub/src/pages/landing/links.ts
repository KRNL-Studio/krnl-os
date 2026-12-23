/* Where the page leads. The code is under the Functional Source License 1.1. */

const SOURCE = 'https://github.com/KRNL-Studio/krnl-os';

export const LINKS = {
  start: 'https://app.krnlcloud.app/signup',
  signIn: '/signin',
  /** The guides are held back on the site until they are finished, so this goes to the ones in the repository. */
  docs: `${SOURCE}/tree/main/docs/guide`,
  ownServer: `${SOURCE}/blob/main/docs/self-hosting.md`,
  source: SOURCE,
  studio: 'https://krnl.studio',
} as const;

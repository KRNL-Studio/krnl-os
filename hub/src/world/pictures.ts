import { api } from '../../shared/api';
import { signedOut } from '@/auth/signedOut';
import type { Own } from '@/theme/contract';
import { subscribeTheme, wearing } from '@/theme/resolver';
import { PICTURES } from '@/theme/worn';

/* The files of the pictures themes have. Each is loaded once, kept on this device under its hash, and taken only if it has that hash. */

type Picture = Pick<NonNullable<Own['picture']>, 'file' | 'hash'>;
const here = new Map<string, Blob>();
const store = async () => await window.caches?.open(PICTURES).catch(() => undefined);
const addressOf = (hash: string) => `/theme-picture/${hash}`;

export async function hashOf(blob: Blob): Promise<string> {
  const sum = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(sum)].map((n) => n.toString(16).padStart(2, '0')).join('');
}

/** Keep one that is already on this device, such as the one that was just picked. */
export async function keepPicture(hash: string, blob: Blob) {
  here.set(hash, blob);
  if (signedOut()) return;
  await (await store())?.put(addressOf(hash), new Response(blob)).catch(() => {});
}

/** The colours of a visit are there before anyone is signed in. AccountTheme says when someone is. */
function signedIn() {
  return new Promise<NonNullable<typeof wearing.client>>((next) => {
    const look = () => {
      if (!wearing.client || wearing.client.isClosed) return;
      stop();
      next(wearing.client);
    };
    const stop = subscribeTheme(look);
    look();
  });
}

/** The file, or an error when it is gone, is not this person's to see, or is not what the theme says it is. */
export async function pictureFile({ file, hash }: Picture): Promise<Blob> {
  const known = here.get(hash) ?? (await (await store())?.match(addressOf(hash)).then((found) => found?.blob(), () => undefined));
  if (known) {
    here.set(hash, known);
    return known;
  }
  const client = await signedIn();
  const { data } = (await client.action(api.appearance.picture, { file })) as { data: string };
  const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/jpeg' });
  if ((await hashOf(blob)) !== hash) throw new Error('Not the picture of this theme');
  await keepPicture(hash, blob);
  return blob;
}

import { useMutation } from 'convex/react';
import { api } from '../../../shared/api';
import type { Own, Theme } from '@/theme/contract';
import { opened, small } from '@/theme/made/photo';
import { base64 } from '@/theme/made/share';
import { hashOf, keepPicture, pictureFile } from '@/world/pictures';
import { useWorkspace } from '../workspace';

/* The picture of a theme that is being made stays on this device. It goes to the workspace's files only when the theme is kept. */

type Picture = NonNullable<Own['picture']>;
/** In place of the name of a file that is not in the workspace yet. */
const HERE = '0'.repeat(32);

/** Makes a picture ready to hang under the app. */
export async function hang(file: Blob): Promise<Picture> {
  return here(await small(await opened(file)));
}
export async function here(picture: Blob): Promise<Picture> {
  const hash = await hashOf(picture);
  await keepPicture(hash, picture);
  return { file: HERE, hash, way: 'dots', strength: 80, blur: 0 };
}

/** Saves a theme to the account, and its picture before it. Answers with the theme as it was saved. */
export function useKeep() {
  const { workspace } = useWorkspace();
  const add = useMutation(api.appearance.addPicture);
  const save = useMutation(api.appearance.save);
  return async (theme: Theme): Promise<Theme> => {
    const picture = theme.own?.picture;
    const kept =
      picture?.file === HERE
        ? { ...theme, own: { ...theme.own, picture: { ...picture, ...(await add({ workspaceId: workspace._id, data: await base64(await pictureFile(picture)) })) } } }
        : theme;
    await save({ value: kept });
    return kept;
  };
}

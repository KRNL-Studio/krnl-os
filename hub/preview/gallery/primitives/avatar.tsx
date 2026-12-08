import { Avatar } from '@/shell/Avatar';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

export const avatar: GalleryEntry = {
  id: 'avatar',
  name: 'Avatar',
  source: 'shell/Avatar.tsx',
  owner: 'wave 1',
  render: () => (
    <>
      <Specimen label="people">
        {SIZES.map((s) => (
          <Avatar key={s} name="Ada Lovelace" size={s} />
        ))}
      </Specimen>
      <Specimen label="agents">
        {SIZES.map((s) => (
          <Avatar key={s} name="Claude" agent size={s} />
        ))}
      </Specimen>
    </>
  ),
};

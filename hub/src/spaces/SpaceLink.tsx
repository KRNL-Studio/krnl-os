import type { ComponentProps } from 'react';
import { Link } from 'react-router';
import { useHomesContext } from '@/homes/context';
import { inDesktopWindow } from '@/shell/locality';
import { goTo } from './go';

/** A link to a page of any of the person's spaces, on this server or another. */
export function SpaceLink({ to, ...rest }: ComponentProps<typeof Link> & { to: string }) {
  const homes = useHomesContext()?.registry;
  return (
    <Link
      to={to}
      {...rest}
      onClick={(e) => {
        if (to.startsWith('/') || !inDesktopWindow()) return;
        e.preventDefault();
        goTo(to, homes);
      }}
    />
  );
}

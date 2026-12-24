import { useEffect } from 'react';

/* What the browser's tab, its list of pages gone back to and a screen reader call the page: what is open, and the place
   it is in. "Launch plan · Launch · KRNL OS" */

let place: string[] = [];
/** The names of what is open, the nearest last: a row lies over its table. */
const open: { name: string }[] = [];

function write() {
  const [section, ...rest] = place;
  document.title = [open[open.length - 1]?.name ?? section, ...rest, 'KRNL OS'].filter(Boolean).join(' · ');
}

/** The section and what it is in, from the address. The shell says this for every page. */
export function useTabPlace(section: string, within?: string) {
  useEffect(() => {
    place = within ? [section, within] : [section];
    write();
    return () => {
      place = [];
      write();
    };
  }, [section, within]);
}

/** The name of the one thing that is open, once it is known. It stands in for the section. */
export function useTabName(name?: string | null) {
  useEffect(() => {
    if (!name) return;
    const mine = { name };
    open.push(mine);
    write();
    return () => {
      open.splice(open.indexOf(mine), 1);
      write();
    };
  }, [name]);
}

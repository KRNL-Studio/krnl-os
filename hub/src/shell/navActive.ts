/**
 * Whether a sidebar link is the page on screen. Docs also owns About me, the decisions, its folders, tables, canvases
 * and app pages, so its link stays lit there. `to` ends in `/docs` for Docs.
 */
export function navActive(pathname: string, to: string): boolean {
  if (pathname === to || pathname.startsWith(to + '/')) return true;
  if (!to.endsWith('/docs')) return false;
  const root = to.slice(0, -'/docs'.length);
  return ['f', 'databases', 'boards', 'apps', 'about', 'decided'].some((kind) => `${pathname}/`.startsWith(`${root}/${kind}/`));
}

/** Keep personal navigation separate between accounts and workspaces on a shared device. */
export type RailChoice = { order: string[]; hidden: string[] };
export const initial = ['today', 'inbox', 'my-issues', 'docs', 'chat', 'agents'];
const key = (workspace: string, member: string) => 'atlas.rail.' + workspace + '.' + member;

export function readRail(workspace: string, member: string) {
  try {
    return localStorage.getItem(key(workspace, member));
  } catch {
    return null;
  }
}

export function saveRail(workspace: string, member: string, choice: RailChoice) {
  try {
    localStorage.setItem(key(workspace, member), JSON.stringify(choice));
    window.dispatchEvent(new Event('atlas.rail'));
    return true;
  } catch {
    return false;
  }
}

export function watchRail(update: () => void) {
  window.addEventListener('storage', update);
  window.addEventListener('atlas.rail', update);
  return () => {
    window.removeEventListener('storage', update);
    window.removeEventListener('atlas.rail', update);
  };
}

export function railChoice(raw: string | null, allowed: string[]): RailChoice {
  let choice = { order: initial, hidden: allowed.filter((id) => !initial.includes(id) && !id.startsWith('p/')) };
  try {
    const saved = raw && JSON.parse(raw);
    if (Array.isArray(saved?.order) && Array.isArray(saved.hidden))
      choice = {
        // Today came after the first saved choices, and it comes first. Apps came later still, and waits to be asked for.
        order: saved.order.includes('today') ? saved.order : ['today', ...saved.order],
        hidden: saved.order.includes('apps') ? saved.hidden : [...saved.hidden, 'apps'],
      };
  } catch {
    // Use the defaults if the saved choice is damaged.
  }
  const permitted = new Set(allowed);
  const available = (ids: string[]) => [...new Set(ids)].filter((id) => permitted.has(id));
  return { order: available([...choice.order, ...allowed]), hidden: available(choice.hidden) };
}

export function moveRail(choice: RailChoice, source: string, target: string) {
  if (source.startsWith('p/') !== target.startsWith('p/')) return choice;
  const order = choice.order.slice();
  const start = order.indexOf(source);
  const end = order.indexOf(target);
  if (start < 0 || end < 0 || start === end) return choice;
  order.splice(start, 1);
  order.splice(end, 0, source);
  return { ...choice, order };
}

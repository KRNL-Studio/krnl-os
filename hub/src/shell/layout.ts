export type ShellLayout = {
  version: 1;
  id: string;
  name: string;
  navigation: 'rail' | 'path' | 'tree';
  index: 'column' | 'in-page';
  footer: boolean;
};

export const layouts: readonly ShellLayout[] = [
  { version: 1, id: 'rail', name: 'Rail', navigation: 'rail', index: 'column', footer: true },
  { version: 1, id: 'path', name: 'Path', navigation: 'path', index: 'column', footer: true },
  { version: 1, id: 'tree', name: 'Tree', navigation: 'tree', index: 'in-page', footer: true },
];
export const defaultLayout = 'rail';
export const layoutKey = 'atlas.layout';

export function isShellLayout(value: unknown): value is ShellLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Partial<ShellLayout>;
  return (
    v.version === 1 &&
    typeof v.id === 'string' &&
    /^[a-z][a-z0-9-]*$/.test(v.id) &&
    typeof v.name === 'string' &&
    !!v.name.trim() &&
    (v.navigation === 'rail' || v.navigation === 'path' || v.navigation === 'tree') &&
    (v.index === 'column' || v.index === 'in-page') &&
    typeof v.footer === 'boolean'
  );
}

type Layers = {
  registry?: { layouts: readonly ShellLayout[]; defaultChoice: string };
  workspace?: ShellLayout | string;
  personal?: ShellLayout | string;
  device?: ShellLayout | string;
};

export function resolveLayout({
  registry = { layouts, defaultChoice: defaultLayout },
  workspace,
  personal,
  device,
}: Layers = {}): ShellLayout {
  const find = (id: string) => registry.layouts.find((item) => isShellLayout(item) && item.id === id);
  const fallback = find(registry.defaultChoice) ?? layouts.find((item) => item.id === defaultLayout)!;
  const choice = device ?? personal ?? workspace;
  if (typeof choice === 'string') return find(choice) ?? fallback;
  return isShellLayout(choice) ? choice : fallback;
}

export function readLayout(): ShellLayout {
  try {
    return resolveLayout({ device: localStorage.getItem(layoutKey) ?? undefined });
  } catch {
    return resolveLayout();
  }
}

export function paintLayout(layout: ShellLayout) {
  document.documentElement.dataset.layout = layout.id;
}

export function saveLayout(id: string) {
  const layout = resolveLayout({ device: id });
  try {
    localStorage.setItem(layoutKey, layout.id);
  } catch {
    // The choice still applies to this window.
  }
  paintLayout(layout);
  window.dispatchEvent(new Event(layoutKey));
}

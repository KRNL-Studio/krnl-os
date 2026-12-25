import type { TabsBlock, UiBlock, UiPageSpecV1 } from '@/components/intelligent-ui';

/** The tabs an app is made of, when they are all there is of it. They stand on its cover, and the open one is in the address. */
export function coverTabs(spec: UiPageSpecV1 | undefined): TabsBlock | undefined {
  let block: UiBlock | undefined = spec?.root;
  while (block?.type === 'stack' && block.children.length === 1) block = block.children[0];
  return block?.type === 'tabs' && block.tabs.length > 1 ? block : undefined;
}

export const TAB = 'tab';

/** The tab an address opens: the one it names, or the first. */
export const openTab = (tabs: TabsBlock | undefined, search: URLSearchParams): string | undefined =>
  (tabs?.tabs.find((t) => t.id === search.get(TAB)) ?? tabs?.tabs[0])?.id;

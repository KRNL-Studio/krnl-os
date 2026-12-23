import { HELD_PAGES, LEGAL_PAGES } from '../../shared/legal';

// The seven policies are public. The download page and guides are still in development.
export const heldPages = import.meta.env.DEV ? [] : HELD_PAGES;
export const visiblePages = LEGAL_PAGES.filter((page) => !heldPages.some((slug) => slug === page.slug));

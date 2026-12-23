/** A screen with no pointer to rest on a thing, such as a tablet: what shows on hover needs another way in. */
export const noHover = () => typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches;

/** Where to send someone to try dev mode on a connected app: its address with #krnl, which the app's
 *  loader (packages/devmode/src/loader.ts) takes as "open dev mode". Sites hold bare origins. */
export const openWithDevmode = (origin: string) => `${origin}/#krnl`;

/** The keys that open and close dev mode on the app, as the viewer's keyboard names them. */
export const devmodeShortcut = (mac: boolean) => [mac ? 'Option' : 'Alt', 'Shift', 'K'];

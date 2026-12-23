/** Where to send someone to try dev mode on a connected app: its address with #krnl, which the app's
 *  snippet (src/devmode/embed/loader.ts) takes as "open dev mode". Sites hold bare origins. */
export const openWithDevmode = (origin: string) => `${origin}/#krnl`;

/** Whether KRNL OS is served from a loopback address, as the local app is. Then the snippet and the Test
 *  panel's passes come from this computer, so they work only for apps opened in a browser on it. */
export function onThisComputer(origin: string) {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

/** The keys that open and close dev mode on the app, as the viewer's keyboard names them. */
export const devmodeShortcut = (mac: boolean) => [mac ? 'Option' : 'Alt', 'Shift', 'K'];

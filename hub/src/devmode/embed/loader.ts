/* devmode.js: the one script an app includes.

     <script src="https://os.krnl.studio/devmode.js" data-site="SITE_ID" async></script>

   It does nothing until someone opens dev mode in this tab (#krnl in the address, or Alt+Shift+K),
   and then loads the overlay from KRNL OS. It reads nothing from the page and sends nothing. */
import type { Config } from './protocol';

(() => {
  const script = document.currentScript as HTMLScriptElement | null;
  const site = script?.dataset.site;
  if (!script || !site || !/^[a-z0-9]{16,40}$/.test(site)) return;
  const w = window as Window & { __krnlDevmode?: Config };
  if (w.__krnlDevmode) return;
  const config: Config = { site, base: new URL(script.src).origin, build: script.dataset.build, mount: script.dataset.mount };
  const KEY = 'krnl.devmode';
  let loaded = false;

  const open = () => {
    try {
      sessionStorage.setItem(KEY, site);
    } catch {
      // Private windows may refuse storage; dev mode then lasts until the page reloads.
    }
    if (loaded) return config.toggle?.();
    loaded = true;
    w.__krnlDevmode = config;
    const s = document.createElement('script');
    s.src = `${config.base}/devmode-overlay.js`;
    s.async = true;
    document.head.appendChild(s);
  };

  const asked = () => /(^|[#&])krnl(&|$)/.test(location.hash);
  let remembered = false;
  try {
    remembered = sessionStorage.getItem(KEY) === site;
  } catch {
    remembered = false;
  }
  if (remembered || asked()) open();
  window.addEventListener('hashchange', () => {
    if (asked() && !loaded) open();
  });
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyK') {
        e.preventDefault();
        open();
      }
    },
    true,
  );
})();

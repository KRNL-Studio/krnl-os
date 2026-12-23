/* The board is a same-origin page. Mirror the resolved sheet before the first
   paint and whenever it changes, including edits within the same appearance.
   The fallback in style.css also works when the board opens on its own. */
if (parent !== window) {
  try {
    const source = parent.document.getElementById('krnl-theme');
    if (source) {
      const sheet = document.createElement('style');
      sheet.id = source.id;
      document.head.append(sheet);
      const update = () => {
        const root = document.documentElement;
        root.dataset.art = parent.document.documentElement.dataset.art;
        root.classList.toggle('dark', parent.document.documentElement.classList.contains('dark'));
        root.style.colorScheme = parent.document.documentElement.style.colorScheme;
        sheet.textContent = source.textContent;
        window.dispatchEvent(new Event('krnl-theme'));
      };
      const observer = new MutationObserver(update);
      observer.observe(source, { childList: true, characterData: true, subtree: true });
      window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
      update();
    }
  } catch {
    // A different origin cannot supply the app sheet.
  }
}

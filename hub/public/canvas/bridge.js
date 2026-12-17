/*
 * The canvas runs in a frame inside the hub. It never talks to the server
 * itself: everything goes to the page around it, which owns the Convex
 * connection, permissions and navigation. Calls are request/reply over
 * postMessage; the page also pushes (remote ops, media, commands).
 */
(() => {
  const pending = new Map();
  let seq = 0;
  // A Map, so only the names the canvas registered are handlers: never a name every object has.
  const handlers = new Map();

  addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.atlas !== 1) return;
    if (m.type === 'reply') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      m.ok ? p.resolve(m.value) : p.reject(new Error(m.error || 'failed'));
    } else if (m.type === 'push' && typeof m.name === 'string' && handlers.has(m.name)) {
      handlers.get(m.name)(m.value);
    }
  });

  window.Bridge = {
    call(method, params) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        parent.postMessage({ atlas: 1, type: 'call', id, method, params: params ?? {} }, location.origin);
      });
    },
    tell(name, value) {
      parent.postMessage({ atlas: 1, type: 'tell', name, value }, location.origin);
    },
    on(name, fn) {
      handlers.set(name, fn);
    },
  };

  // Keyboard events do not cross an iframe boundary. Let the app shell see
  // modified shortcuts while the canvas has focus; the canvas keeps its own
  // editing shortcuts and the shell decides which app-wide keys it handles.
  addEventListener('keydown', (e) => {
    if (!e.metaKey && !e.ctrlKey) return;
    if (e.key.toLowerCase() === 'k') e.preventDefault();
    // While text is being typed on the canvas, the app leaves its keys alone (⌘B there means bold).
    const t = e.target;
    const typing = !!(t && t.closest && t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
    parent.postMessage({ atlas: 1, type: 'tell', name: 'shortcut', value: {
      key: e.key, code: e.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey,
      altKey: e.altKey, shiftKey: e.shiftKey, typing,
    } }, location.origin);
  }, true);
})();

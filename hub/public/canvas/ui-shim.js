/*
 * What app.js expects of the old app's navigation shell, answered by the page
 * around the frame: toasts, going to another board, the list of boards to link
 * to. The canvas is the only screen in here.
 */
const UI = {
  route: { name: 'board', params: {} },
  settings: {},
  screens: {},
  lib: {
    index: [],
    boards() { return this.index.filter((b) => b.kind !== 'note'); },
    notes() { return []; },
    folders: [],
  },
  register(name, def) { this.screens[name] = def; },
  go(name, params) {
    if (name === 'board' && params?.path && params.path !== Store.path) Bridge.tell('open', params.path);
    else if (name !== 'board') Bridge.tell('navigate', name);
  },
  async refresh() {
    try { this.lib.index = (await Bridge.call('boards.list')) || []; } catch { /* keep the old list */ }
  },
  toast(msg) { Bridge.tell('toast', msg); },
  prompt(label, value) { return Promise.resolve(window.prompt(label, value ?? '')); },
  confirm(msg) { return Promise.resolve(window.confirm(msg)); },
  palette: { open() { Bridge.tell('palette'); }, add() {}, command() {} },
  capture: { open() {} },
  esc: (t) => String(t ?? '').replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[m]),
  init() {},
};
window.UI = UI;

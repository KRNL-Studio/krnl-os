/* Where the tool bar sits (docs/design/kernel-ui-spec.md 7, Boards): docked at the bottom, centred under the
   part of the canvas the inspector leaves free. When the view bar in the bottom right corner would run into
   it, it slides left to make room, and when there is not room for both in one line it rises above the view
   bar. A phone always has it above (chrome.css). The bar's place is set with two variables, so the
   stylesheet keeps its look and its transitions. */
const Dock = (() => {
  const EDGE = 12, GAP = 8;
  let queued = 0;

  /** Where the bar goes in a window `width` wide, with `side` px of inspector open on the right, for a tool bar
      `tools` wide and a view bar `status` wide (0 when hidden). Pure, so it is tested without a page. */
  function place({ width, side, tools, status }) {
    const right = width - side;
    // Where the view bar ends up, not where it is: it slides beside the inspector with a transition, so its box
    // is still on the way when the inspector opens. It sits 12px in from the free canvas's right edge.
    const statusLeft = status ? right - EDGE - status : right;
    let left = (right - tools) / 2;
    let raised = false;
    if (left + tools > statusLeft - GAP) left = statusLeft - GAP - tools;
    if (left < EDGE) {
      left = Math.max(EDGE, (right - tools) / 2);
      raised = true;
    }
    return { left: Math.round(left), raised };
  }

  function layout() {
    queued = 0;
    const tools = document.getElementById('tools');
    const status = document.getElementById('status');
    const side = document.getElementById('side');
    if (!tools || !status) return;
    // A fixed element has no offsetParent, so a hidden bar is one with no width.
    const at = place({
      width: innerWidth,
      side: side && !side.classList.contains('hidden') ? side.offsetWidth : 0,
      tools: tools.offsetWidth,
      status: status.offsetWidth,
    });
    document.body.style.setProperty('--dock-left', `${at.left}px`);
    document.body.classList.toggle('dock-raised', at.raised);
  }

  function schedule() {
    if (!queued) queued = requestAnimationFrame(layout);
  }

  addEventListener('resize', schedule);
  // The inspector opening or closing, presenting, a board turning view only, the layout switch's label.
  new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  addEventListener('DOMContentLoaded', schedule);
  if (typeof ResizeObserver !== 'undefined') {
    const watch = new ResizeObserver(schedule);
    const start = () => {
      for (const id of ['tools', 'status', 'side']) {
        const node = document.getElementById(id);
        if (node) watch.observe(node);
      }
    };
    if (document.readyState === 'loading') addEventListener('DOMContentLoaded', start);
    else start();
  }
  schedule();
  return { layout, place };
})();
window.Dock = Dock;

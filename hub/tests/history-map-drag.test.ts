// @vitest-environment happy-dom
// Dragging on the history map's minimap. Before, only pointerup ended the drag, so a cancelled touch left the move
// listener on and later moves over the minimap kept moving the map.
import { expect, test, vi } from 'vitest';
import { followPointer } from '../src/history/map/drag';

const pointer = (type: string, pointerId = 1) => new PointerEvent(type, { pointerId, bubbles: true });

test.each(['pointerup', 'pointercancel', 'lostpointercapture'])('%s ends the drag', (end) => {
  const el = document.createElement('canvas');
  document.body.append(el);
  const move = vi.fn();
  followPointer(el, pointer('pointerdown'), move);
  el.dispatchEvent(pointer('pointermove'));
  expect(move).toHaveBeenCalledTimes(1);
  el.dispatchEvent(pointer(end));
  el.dispatchEvent(pointer('pointermove'));
  expect(move).toHaveBeenCalledTimes(1);
  el.remove();
});

test("another pointer's moves and ends do not touch the drag", () => {
  const el = document.createElement('canvas');
  const move = vi.fn();
  followPointer(el, pointer('pointerdown', 1), move);
  el.dispatchEvent(pointer('pointermove', 2));
  el.dispatchEvent(pointer('pointerup', 2));
  expect(move).not.toHaveBeenCalled();
  el.dispatchEvent(pointer('pointermove', 1));
  expect(move).toHaveBeenCalledTimes(1);
});

import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import {
  createLoop,
  createPrint,
  type Again,
  type Drawing,
  type Loop,
  type Print,
  type PrintState,
  type TaskOptions,
  type Tick,
} from './index';

/** One loop for as long as the page is mounted. It is made after the first paint, never on the server. */
export function useLoop(): Loop | null {
  const [loop, setLoop] = useState<Loop | null>(null);
  useEffect(() => {
    const made = createLoop();
    setLoop(made);
    return () => {
      made.dispose();
      setLoop(null);
    };
  }, []);
  return loop;
}

/**
 * Run `frame` while `element` is on the screen and it has something to do. It may read refs and the latest props and state, and it
 * writes to the page by hand so that motion never waits for a render. Answers a function that asks for another frame.
 */
export function useFrame(
  loop: Loop | null,
  element: RefObject<Element | null>,
  frame: (tick: Tick) => Again,
  { follow }: TaskOptions = {},
): () => void {
  const waker = useRef<() => void>(() => {});
  const onFrame = useEffectEvent(frame);
  useEffect(() => {
    if (!loop || !element.current) return;
    const task = loop.run(element.current, (tick) => onFrame(tick), { follow });
    waker.current = task.wake;
    return () => {
      waker.current = () => {};
      task.stop();
    };
  }, [loop, element, follow]);
  const [wake] = useState(() => () => waker.current());
  return wake;
}

type PrintHandle = {
  state: PrintState;
  /** Draw again: something the frame reads has changed. */
  wake: () => void;
};

/** A print that fills `host`, and the frame that draws it. The rules are those of `useFrame`. */
export function usePrint<D extends Drawing>(
  loop: Loop | null,
  host: RefObject<HTMLElement | null>,
  drawing: D,
  frame: (print: Print<D>, tick: Tick) => Again,
  options?: TaskOptions,
): PrintHandle {
  const print = useRef<Print<D> | null>(null);
  const [state, setState] = useState<PrintState>('waiting');
  const wake = useFrame(loop, host, (tick) => (print.current ? frame(print.current, tick) : false), options);
  useEffect(() => {
    if (!loop || !host.current) return;
    const made = createPrint(host.current, drawing, { loop, onChange: wake, onState: setState });
    print.current = made;
    return () => {
      print.current = null;
      made.dispose();
    };
  }, [loop, host, drawing, wake]);
  return { state, wake };
}

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { homeScopedKey, safeStorage, saveHomeItem } from '@/homes/scope';
import { useWorkspace } from '@/shell/workspace';

/*
 * How far a person has read each channel, kept on this device: the time of the newest message they have seen. A channel this
 * device has not opened counts as read up to the first time chat opened here, so a new device does not call everything new.
 */
type Marks = Record<string, number>;

const listeners = new Set<() => void>();
const parsed = new Map<string, { text: string | null; marks: Marks | null }>();

function readMarks(key: string): Marks | null {
  const text = safeStorage()?.getItem(key) ?? null;
  const last = parsed.get(key);
  if (last && last.text === text) return last.marks;
  let marks: Marks | null = null;
  try {
    const value = text && (JSON.parse(text) as Marks);
    if (value && typeof value.since === 'number') marks = value;
  } catch {
    // Not ours to read: start again.
  }
  parsed.set(key, { text, marks });
  return marks;
}

function writeMark(key: string, channelId: string, at: number) {
  const marks = readMarks(key) ?? { since: Date.now() };
  if ((marks[channelId] ?? 0) >= at) return;
  try {
    saveHomeItem(safeStorage(), key, JSON.stringify({ ...marks, [channelId]: at }));
  } catch {
    // A full or blocked store only costs the mark.
  }
  listeners.forEach((tell) => tell());
}

const subscribe = (tell: () => void) => {
  listeners.add(tell);
  window.addEventListener('storage', tell);
  return () => {
    listeners.delete(tell);
    window.removeEventListener('storage', tell);
  };
};

/** How far each channel is read here. Without any marks yet, all of it. */
export function useReadMarks() {
  const w = useWorkspace();
  const client = useConvex();
  const key = homeScopedKey(`atlas.read.${w.me._id}`, client.homeId);
  const marks = useSyncExternalStore(subscribe, () => readMarks(key), () => null);
  return useMemo(
    () => ({
      upTo: (channelId: string) => (marks ? (marks[channelId] ?? marks.since) : Infinity),
      read: (channelId: string, at: number) => writeMark(key, channelId, at),
    }),
    [marks, key],
  );
}

/** Marks a channel read while it is on screen, and says where the reader had got to when they came to it. */
export function useReading(channelId: string, newest: number | undefined): number {
  const marks = useReadMarks();
  const [came, setCame] = useState(() => marks.upTo(channelId));
  const [shown, setShown] = useState(() => document.visibilityState === 'visible');
  const { read } = marks;
  useEffect(() => {
    if (shown && newest) read(channelId, newest);
  }, [shown, channelId, newest, read]);
  useEffect(() => {
    const change = () => {
      const visible = document.visibilityState === 'visible';
      // What comes while the window is out of sight is new when they are back.
      if (!visible && newest) setCame(newest);
      setShown(visible);
    };
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, [newest]);
  return came;
}

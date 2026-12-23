import { useSyncExternalStore } from 'react';
import { artOf } from './contract';
import { activeLook, activeTheme, subscribeTheme } from './resolver';

/** This device's own part of the look: the sidebar, text size and corners. */
export const useLook = () => useSyncExternalStore(subscribeTheme, activeLook);

const words = () => activeLook().words;
/** Whether the sidebar keeps its words, for what must not draw again while a text size is being tried out. */
export const useRailWords = () => useSyncExternalStore(subscribeTheme, words);

const print = () => artOf(activeTheme()).print;
/** How much art is on show. Without any ('off') there is no print and no canvas, and anything drawn as dots takes its plain form. */
export const usePrintLevel = () => useSyncExternalStore(subscribeTheme, print);

import { createContext, useContext } from 'react';

type Slots = { column: HTMLDivElement | null; inline: boolean };
export const Regions = createContext<Slots | null>(null);

export function useIndexBesidePage() {
  return useContext(Regions)?.inline === false;
}

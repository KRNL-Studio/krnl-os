import type { Scene } from './stage';

/** Where on the mark each AI's cursor rides: ridge, speed and start. Three is as many as it has room for. */
export const RIDES = [
  { ridge: 8, speed: 0.055, start: 0.2 },
  { ridge: 4, speed: 0.04, start: 0.65 },
  { ridge: 1, speed: 0.048, start: 0.45 },
];

/** A light for each of these AIs, as many as there is room for. */
export const lampsFor = (ais: readonly { id: string; name: string }[]): Scene['lamps'] =>
  ais.slice(0, RIDES.length).map(({ id, name }, i) => ({ ...RIDES[i], id, name }));

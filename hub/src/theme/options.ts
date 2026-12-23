import { shipped } from './builtins';
import { motionPresets, type ArtChoice, type Density, type Motion } from './contract';

/** Every theme a person can pick, in the order they are offered. `system` follows the device between the light and the dark one. */
export const THEMES: readonly { value: string; label: string }[] = [
  ...shipped.themes.map(({ id, name }) => ({ value: id, label: name })),
  { value: 'system', label: 'System' },
];

export const SPACES: { value: Density; label: string }[] = [
  { value: 'comfortable', label: 'Roomy' },
  { value: 'regular', label: 'Regular' },
  { value: 'compact', label: 'Tight' },
];
export const PROJECT_COLOURS: { value: NonNullable<ArtChoice['colours']>; label: string }[] = [
  { value: 'loud', label: 'Loud' },
  { value: 'quiet', label: 'Quiet' },
  { value: 'off', label: 'None' },
];
export const MOVEMENTS: { value: keyof typeof motionPresets; label: string }[] = [
  { value: 'lively', label: 'Lively' },
  { value: 'standard', label: 'Full' },
  { value: 'calm', label: 'Calm' },
  { value: 'still', label: 'Still' },
];

/** Which of those a theme's motion is, or undefined for one of its own. */
export const movementOf = (motion: Motion) =>
  MOVEMENTS.find(({ value }) => {
    const preset = motionPresets[value];
    return motion.still ? preset.still : !preset.still && preset.tempo === motion.tempo && preset.distance === motion.distance;
  })?.value;

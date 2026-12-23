import { optionSwatch, type OptionTone } from './presentation';

/** Every view uses the same named swatch as the canvas and property editor. */
export function optionTone(color: string | undefined): OptionTone {
  return optionSwatch(color).tone;
}

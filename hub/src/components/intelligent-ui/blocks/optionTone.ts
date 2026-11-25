import { BADGE_TONES, type BadgeTone } from '@/components/ui/badge';
import { optionTone } from '@/databases/optionTone';

/** An option's pill tone: a tone name as it is (templates use these), or the nearest tone to a stored colour. */
export function toneFor(color: string | undefined): BadgeTone {
  if (color && (BADGE_TONES as readonly string[]).includes(color)) return color as BadgeTone;
  return optionTone(color);
}

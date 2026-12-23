import { TRIAL_DAYS } from '../../../shared/pricing';
import type { Live } from './live';

/** The small line beside every Start free button. */
export const trialLine = ({ noCardTrial }: Live) =>
  noCardTrial ? `${TRIAL_DAYS} days free. No card.` : `${TRIAL_DAYS} days free.`;

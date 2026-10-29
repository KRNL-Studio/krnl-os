import { LEGAL_LIVE } from '../../shared/legal';

/** The legal pages are shown on production only once they are live; local development and verification show the drafts. */
export const legalShown = LEGAL_LIVE || import.meta.env.DEV;

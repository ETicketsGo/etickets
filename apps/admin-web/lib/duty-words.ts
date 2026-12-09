/**
 * The duty words now live in `@eticketsgo/shared-types` (duty-words.ts), so the staff screen and
 * the staff-access alert email name a duty the same way. Re-exported here so existing imports
 * keep working.
 */
export { DUTY_WORDS, dutyLabel, dutyWhat } from '@eticketsgo/shared-types';

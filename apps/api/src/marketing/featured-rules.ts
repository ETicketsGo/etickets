import { HttpStatus } from '@nestjs/common';
import { AppException, ErrorCodes } from '../common/errors';

export const FEATURE_MAX_DAYS = 90;
export const REJECT_REASON_MIN = 10;
const DAY_MS = 24 * 3600_000;

const bad = (message: string) =>
  new AppException(ErrorCodes.VALIDATION_FAILED, message, HttpStatus.BAD_REQUEST);

/** The dates an organizer would like (both optional, but together they must make sense). */
export function checkPreferredDates(
  from: Date | null,
  until: Date | null,
  now: Date = new Date(),
): void {
  if (from && until && until.getTime() <= from.getTime()) {
    throw bad('The preferred end date must be after the start date.');
  }
  if (until && until.getTime() <= now.getTime())
    throw bad('The preferred end date is in the past.');
}

/** The dates a Super Admin grants: both required, in order, in the future, at most 90 days. */
export function checkApprovedWindow(from: Date, until: Date, now: Date = new Date()): void {
  if (until.getTime() <= from.getTime()) throw bad('The end date must be after the start date.');
  if (until.getTime() <= now.getTime()) throw bad('The end date is in the past.');
  if (until.getTime() - from.getTime() > FEATURE_MAX_DAYS * DAY_MS) {
    throw bad(`A featured spot lasts at most ${FEATURE_MAX_DAYS} days.`);
  }
}

export const FILM_NOT_FEATURABLE =
  'Films cannot be featured on the home page. Films are listed on the Movies pages.';

/** A film lives on the Movies pages; the home Featured row lists events, so a film never shows. */
export function assertNotFilm(experienceType: string | null | undefined): void {
  if (experienceType === 'MOVIE') throw bad(FILM_NOT_FEATURABLE);
}

export function checkRejectReason(reason: string | undefined | null): string {
  const r = (reason ?? '').trim();
  if (r.length < REJECT_REASON_MIN) {
    throw bad(`Tell the organizer why (at least ${REJECT_REASON_MIN} characters).`);
  }
  return r;
}

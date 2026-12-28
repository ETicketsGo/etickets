import {
  TEST_EVENT_COUNT_WORDS,
  TEST_EVENT_DEPENDENCIES,
  TEST_EVENT_IN_FLIGHT,
} from '@eticketsgo/shared-types';

/**
 * The super admin's test-event panel, as words and rules the page renders.
 *
 * The API decides (it re-checks everything inside its transaction); these only keep the console
 * from offering a button the API would refuse, and say why in plain words.
 */

/** May the confirm button be pressed? The typed name must match exactly, the reason be long enough. */
export function confirmReady(
  typedTitle: string,
  eventTitle: string,
  reason: string,
  reasonMin: number,
): boolean {
  return typedTitle.trim() === eventTitle.trim() && reason.trim().length >= reasonMin;
}

/** The verdict as a person says it. */
export function verdictWords(verdict: 'DELETABLE' | 'ARCHIVE_ONLY'): string {
  return verdict === 'DELETABLE'
    ? 'Can be deleted: nothing refers to this event'
    : 'Archive only: records refer to this event';
}

export interface CountRow {
  key: string;
  label: string;
  count: number;
  /** `record`: stops a delete. `in-flight`: stops an archive until finished. */
  kind: 'record' | 'in-flight';
}

/** Every count in a fixed order, records first, then what is in flight. */
export function countRows(counts: Record<string, number>): CountRow[] {
  return [
    ...TEST_EVENT_DEPENDENCIES.map((key) => ({
      key,
      label: TEST_EVENT_COUNT_WORDS[key],
      count: counts[key] ?? 0,
      kind: 'record' as const,
    })),
    ...TEST_EVENT_IN_FLIGHT.map((key) => ({
      key,
      label: TEST_EVENT_COUNT_WORDS[key],
      count: counts[key] ?? 0,
      kind: 'in-flight' as const,
    })),
  ];
}

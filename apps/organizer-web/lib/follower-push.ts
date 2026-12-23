import type { BadgeTone, FollowerPushSummary } from '@eticketsgo/web-kit';

/** "09:00, Sat 10 Jan" in the venue's time zone. */
function venueTime(iso: string, timeZone: string): string {
  const at = new Date(iso);
  try {
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
    const day = at.toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone,
    });
    return `${time}, ${day}`;
  } catch {
    return at.toISOString();
  }
}

/** When a push confirmed now goes out, in a sentence. Quiet hours are 21:00-09:00 venue time. */
export function sendTimeWords(sendAt: string, timeZone: string, now = Date.now()): string {
  if (new Date(sendAt).getTime() <= now + 60_000) return 'It goes out now.';
  return `It is night at the venue (no pushes 21:00-09:00), so it waits until ${venueTime(sendAt, timeZone)} venue time.`;
}

const SKIP_WORDS: Record<string, string> = {
  EVENT_NOT_SELLING: 'the event had stopped selling',
  EVENT_NOT_PUBLISHED: 'the event was no longer published',
  NO_UPCOMING_SHOW: 'the event had no upcoming date',
  ORG_NOT_APPROVED: 'the organization was not approved',
  SWITCHED_OFF: 'follower pushes were switched off',
  NO_TIME_ZONE: 'the venue had no time zone',
};

/** The badge and sentence for an announcement that already exists. */
export function followerPushStatusWords(
  a: FollowerPushSummary,
  timeZone: string | null,
): { label: string; tone: BadgeTone; detail: string } {
  if (a.status === 'SCHEDULED') {
    const at = timeZone ? `${venueTime(a.sendAt, timeZone)} venue time` : 'shortly';
    return {
      label: 'Scheduled',
      tone: 'info',
      detail: `Goes out ${at}. ${a.eligible} followers could get it when you confirmed.`,
    };
  }
  if (a.status === 'SKIPPED') {
    const why = SKIP_WORDS[a.skipReason ?? ''] ?? 'it could no longer be sent';
    return { label: 'Not sent', tone: 'neutral', detail: `Not sent because ${why}.` };
  }
  return {
    label: 'Sent',
    tone: 'success',
    detail: `Delivered to ${a.sent} of ${a.queued ?? 0} followers${
      a.pending ? `, ${a.pending} still sending` : ''
    }${a.failed ? `, ${a.failed} could not be reached` : ''}.`,
  };
}

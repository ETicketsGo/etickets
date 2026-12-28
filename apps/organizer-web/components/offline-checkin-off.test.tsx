import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfflineCheckinOff } from './offline-checkin-off';

describe('OfflineCheckinOff', () => {
  it('says plainly it is not switched on, and offers no retry', () => {
    const html = renderToStaticMarkup(<OfflineCheckinOff eventId="ev1" />);
    expect(html).toContain('Offline check-in is not switched on for your account.');
    expect(html).toContain('Ordinary check-in works as usual.');
    expect(html).not.toMatch(/try again|retry/i);
    expect(html).toContain('/organizer/events/ev1/checkin');
  });
});

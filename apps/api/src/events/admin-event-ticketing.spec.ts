import { AdminPermission } from '@eticketsgo/shared-types';
import { ADMIN_PERMISSION_KEY } from '../common/decorators';
import { AdminEventsController } from './events.controller';
import { assembleAdminTicketing } from './admin-event-ticketing';

describe('what the admin event list says about tickets', () => {
  const events = [
    { id: 'hyd', isFree: false },
    { id: 'boise', isFree: false },
    { id: 'market', isFree: true },
    { id: 'empty', isFree: false },
  ];

  const out = assembleAdminTicketing(
    events,
    [
      { eventId: 'hyd', currency: 'INR', minMinor: 39_900, maxMinor: 89_900 },
      { eventId: 'boise', currency: 'usd', minMinor: 1_500, maxMinor: 6_000 },
      { eventId: 'boise', currency: 'CAD', minMinor: 2_000, maxMinor: 2_000 },
      { eventId: 'market', currency: 'USD', minMinor: 0, maxMinor: 0 },
    ],
    [
      { eventId: 'hyd', capacity: 300, sold: 2 },
      { eventId: 'boise', capacity: 120, sold: 0 },
      { eventId: 'market', capacity: 500, sold: 2 },
    ],
  );

  it('gives a price range per currency, never added across currencies', () => {
    expect(out.get('hyd')!.prices).toEqual([
      { currency: 'INR', minMinor: 39_900, maxMinor: 89_900 },
    ]);
    expect(out.get('boise')!.prices).toEqual([
      { currency: 'CAD', minMinor: 2_000, maxMinor: 2_000 },
      { currency: 'USD', minMinor: 1_500, maxMinor: 6_000 },
    ]);
  });

  it('carries free as the organizer declared it', () => {
    expect(out.get('market')!.isFree).toBe(true);
    expect(out.get('hyd')!.isFree).toBe(false);
  });

  it('counts sold out of capacity, and says nothing for an event with no stock', () => {
    expect(out.get('hyd')).toMatchObject({ capacity: 300, sold: 2 });
    expect(out.get('empty')).toEqual({ isFree: false, prices: [], capacity: null, sold: null });
  });
});

describe('the admin event routes', () => {
  it('all need EVENT_REVIEW, including the new overview', () => {
    expect(Reflect.getMetadata(ADMIN_PERMISSION_KEY, AdminEventsController)).toEqual([
      AdminPermission.EVENT_REVIEW,
    ]);
    // No handler-level grant replaces the class one (a handler's would win, not add).
    expect(
      Reflect.getMetadata(ADMIN_PERMISSION_KEY, AdminEventsController.prototype.overview as object),
    ).toBeUndefined();
  });
});

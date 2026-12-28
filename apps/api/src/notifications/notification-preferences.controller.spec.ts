import { NotificationType } from '@eticketsgo/shared-types';
import { NotificationPreferencesController, typesFor } from './notification-preferences.controller';

/*
  The organizer daily sales summary can be switched off per person (QA 2026-12-16 found the
  setting was reachable by nobody). It is offered only to people who run an organization, and a
  customer cannot set it through the API either.
*/
describe('notification preferences: organizer settings', () => {
  const summary = NotificationType.ORGANIZER_DAILY_SALES_SUMMARY;

  it('offers the daily sales summary to owners and managers only', () => {
    expect(typesFor(['ORGANIZER_OWNER'])).toContain(summary);
    expect(typesFor(['CUSTOMER', 'ORGANIZER_MANAGER'])).toContain(summary);
    expect(typesFor(['CUSTOMER'])).not.toContain(summary);
    expect(typesFor(['CHECKIN_STAFF'])).not.toContain(summary);
    expect(typesFor(['CUSTOMER'])).toContain(NotificationType.BOOKING_CONFIRMED);
  });

  function harness() {
    const preferences = { list: jest.fn().mockResolvedValue([]), setPreference: jest.fn() };
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ phone: null, phoneVerifiedAt: null }) },
    };
    const suppression = { isSuppressed: jest.fn().mockResolvedValue(false) };
    const controller = new NotificationPreferencesController(
      preferences as never,
      prisma as never,
      suppression as never,
    );
    return { controller, preferences };
  }

  const user = (roles: string[]) =>
    ({ id: 'u1', email: 'u1@example.test', fullName: 'U', roles }) as never;

  it('lets an organizer switch the summary email off, and lists it for them', async () => {
    const { controller, preferences } = harness();
    const view = await controller.update(user(['ORGANIZER_OWNER']), {
      type: summary,
      channel: 'email',
      enabled: false,
    });
    expect(preferences.setPreference).toHaveBeenCalledWith('u1', summary, 'email', false);
    expect(view.types.map((t: { type: string }) => t.type)).toContain(summary);
  });

  it('refuses the summary setting for a customer and stores nothing', async () => {
    const { controller, preferences } = harness();
    await expect(
      controller.update(user(['CUSTOMER']), { type: summary, channel: 'email', enabled: false }),
    ).rejects.toMatchObject({ status: 403 });
    expect(preferences.setPreference).not.toHaveBeenCalled();
  });

  it('does not list the summary for a customer', async () => {
    const { controller } = harness();
    const view = await controller.get(user(['CUSTOMER']));
    expect(view.types.map((t: { type: string }) => t.type)).not.toContain(summary);
  });
});

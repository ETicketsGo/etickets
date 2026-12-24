import { createAccountBookingSchema, createBookingSchema } from '@eticketsgo/validation';
import { phoneOnlyEmail } from '@eticketsgo/shared-types';
import { BookingsService } from './bookings.service';

/*
  Owner decision 2026-12-24: a signed-in buyer sees no contact box, and a phone-registered
  customer is not asked for an email just to buy. The signed-in route takes the name and email
  from the account; the guest route still requires both.
*/
const order = {
  eventSessionId: 'ckabcdefghijklmnopqrstuvw',
  items: [{ ticketTypeId: 'ckabcdefghijklmnopqrstuvx', quantity: 1 }],
};

function serviceWith(account: { fullName: string; email: string } | null) {
  const svc = Object.create(BookingsService.prototype) as BookingsService;
  (svc as unknown as { prisma: unknown }).prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(account) },
  };
  return svc;
}
const user = { id: 'u1' } as never;

describe('signed-in booking body', () => {
  it('the account route accepts a body with no name or email; the guest route does not', () => {
    expect(createAccountBookingSchema.safeParse(order).success).toBe(true);
    expect(createBookingSchema.safeParse(order).success).toBe(false);
  });

  it('a placeholder address still cannot be typed in on either route', () => {
    const typed = { ...order, buyerName: 'Asha', buyerEmail: phoneOnlyEmail('+919876543210') };
    expect(createAccountBookingSchema.safeParse(typed).success).toBe(false);
    expect(createBookingSchema.safeParse(typed).success).toBe(false);
  });

  it('a phone-only account books with its own account address and its name', async () => {
    const email = phoneOnlyEmail('+919876543210');
    const body = await serviceWith({ fullName: 'Asha Rao', email }).withAccountBuyer(
      user,
      order as never,
    );
    expect(body.buyerName).toBe('Asha Rao');
    expect(body.buyerEmail).toBe(email);
  });

  it('an account with no name yet books as "Customer", never as its phone number', async () => {
    const body = await serviceWith({
      fullName: '',
      email: phoneOnlyEmail('+14155550132'),
    }).withAccountBuyer(user, order as never);
    expect(body.buyerName).toBe('Customer');
  });

  it('what an older client sends is kept as it was', async () => {
    const svc = serviceWith({ fullName: 'Asha Rao', email: 'asha@example.com' });
    const sent = { ...order, buyerName: 'Asha R', buyerEmail: 'tickets@example.com' };
    const body = await svc.withAccountBuyer(user, sent as never);
    expect(body.buyerName).toBe('Asha R');
    expect(body.buyerEmail).toBe('tickets@example.com');
  });
});

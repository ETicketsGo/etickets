import type { Request } from 'express';
import { GuestBookingsController } from './bookings.controller';
import type { CreateBookingInput } from '@eticketsgo/validation';

/*
  Organizer feedback: a guest booking must carry a mobile number. The rule lives on one line of
  the guest route; without this test it could be made optional and every other suite stays green
  (found by an independent review mutating that line).
*/
describe('POST /bookings/guest requires a mobile number', () => {
  const initiate = jest.fn().mockResolvedValue({ id: 'b1' });
  const controller = new GuestBookingsController(
    { initiate } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const req = { headers: {}, socket: {} } as unknown as Request;
  const body = {
    eventSessionId: 's1',
    items: [],
    buyerName: 'Test Guest',
    buyerEmail: 'guest@example.test',
  } as unknown as CreateBookingInput;

  beforeEach(() => initiate.mockClear());

  it.each([undefined, '', '4155550132', '+1 123 555 0132'])(
    'refuses %p with 400 and creates nothing',
    (phone) => {
      expect(() =>
        controller.createGuest({ ...body, buyerPhone: phone } as CreateBookingInput, req),
      ).toThrow(expect.objectContaining({ status: 400 }));
      expect(initiate).not.toHaveBeenCalled();
    },
  );

  it('stores the number in E.164', async () => {
    await controller.createGuest(
      { ...body, buyerPhone: '+91 098765 43210' } as CreateBookingInput,
      req,
    );
    expect(initiate).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ buyerPhone: '+919876543210' }) }),
    );
  });
});

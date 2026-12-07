import { EventImageService } from './event-image.service';

/**
 * Saving a focal point that is already the image's focal point changes nothing.
 *
 * ── THE DEFECT THIS PINS ───────────────────────────────────────────────────────────
 * Every save cut every copy of the picture again and wrote "Event image focal point set" to
 * the event's history, even when the point had not moved: a second click on the same spot,
 * or "Reset to the middle" on a picture already centred. The history filled with rows that
 * recorded no change.
 */
describe('EventImageService.setFocalPoint when the point has not moved', () => {
  const ORGANIZER = { id: 'u-1', roles: ['ORGANIZER'] } as never;

  function setup(stored: { focalX: number | null; focalY: number | null }) {
    const record = jest.fn().mockResolvedValue(undefined);
    const read = jest.fn().mockResolvedValue(null);
    const transaction = jest.fn();
    const prisma = {
      event: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'ev-1', organizationId: 'org-1', status: 'PUBLISHED' }),
      },
      eventImage: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'img-1',
          bytes: null,
          storageKey: 'k',
          contentType: 'image/jpeg',
          ...stored,
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: transaction,
    };
    const service = new EventImageService(
      prisma as never,
      { assertMember: jest.fn().mockResolvedValue(undefined) } as never,
      { record } as never,
      { read } as never,
    );
    return { service, record, read, transaction };
  }

  it('writes nothing and records nothing for the same point', async () => {
    const { service, record, read, transaction } = setup({ focalX: 0.482, focalY: 0.251 });
    await service.setFocalPoint(ORGANIZER, 'ev-1', 'img-1', { x: 0.482, y: 0.251 });
    expect(read).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('treats an unset point as the middle, which is where an upload is cut', async () => {
    const { service, record, transaction } = setup({ focalX: null, focalY: null });
    await service.setFocalPoint(ORGANIZER, 'ev-1', 'img-1', { x: 0.5, y: 0.5 });
    expect(transaction).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('compares after rounding, so a sub-thousandth jitter is the same point', async () => {
    const { service, record } = setup({ focalX: 0.3, focalY: 0.7 });
    await service.setFocalPoint(ORGANIZER, 'ev-1', 'img-1', { x: 0.30004, y: 0.69996 });
    expect(record).not.toHaveBeenCalled();
  });

  it('still goes on to cut the copies when the point really moved', async () => {
    const { service, read } = setup({ focalX: 0.5, focalY: 0.5 });
    // The original is missing here, so the save stops with "could not be found" - after the
    // point it would have stopped at if nothing had changed.
    await expect(
      service.setFocalPoint(ORGANIZER, 'ev-1', 'img-1', { x: 0.25, y: 0.5 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

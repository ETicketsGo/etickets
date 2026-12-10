import { addSeatGroup, emptySessionSeatCounts } from './session-seat-counts';

describe('session seat counts', () => {
  it('leaves blocked seats out of sellable and available, keeps sold seats in', () => {
    const c = emptySessionSeatCounts();
    addSeatGroup(c, { status: 'AVAILABLE', liveHold: false, n: 100 });
    addSeatGroup(c, { status: 'SOLD', liveHold: false, n: 7 }); // sold in a block closed later
    addSeatGroup(c, { status: 'HELD', liveHold: true, n: 3 });
    addSeatGroup(c, { status: 'HELD', liveHold: false, n: 2 }); // lapsed: buyable again
    addSeatGroup(c, { status: 'BLOCKED', liveHold: false, n: 40 }); // closed, hidden, house...
    expect(c).toEqual({ physical: 152, sellable: 112, sold: 7, held: 3, available: 102 });
  });
});

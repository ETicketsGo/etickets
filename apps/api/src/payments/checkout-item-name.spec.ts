import { checkoutItemName } from './checkout-item-name';

describe('checkoutItemName', () => {
  it('is the event title, tidied', () => {
    expect(checkoutItemName('Kids Science Saturday')).toBe('Kids Science Saturday');
    expect(checkoutItemName('  Hasi Ka Adda:\n Hindi   Comedy Night ')).toBe(
      'Hasi Ka Adda: Hindi Comedy Night',
    );
  });

  it('falls back to a neutral label, never an id', () => {
    expect(checkoutItemName(undefined)).toBe('ETicketsGo tickets');
    expect(checkoutItemName(null)).toBe('ETicketsGo tickets');
    expect(checkoutItemName('   ')).toBe('ETicketsGo tickets');
  });

  it('shortens a very long title', () => {
    const name = checkoutItemName('A'.repeat(300));
    expect(name.length).toBe(120);
    expect(name.endsWith('...')).toBe(true);
  });
});

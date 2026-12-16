import { chunk, noLongerOnSaleNote, orderByIds, toggledIds } from '../saved-events';

describe('saved events rules', () => {
  it('splits ids into catalogue-sized requests', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `e${i}`);
    expect(chunk(ids).map((c) => c.length)).toEqual([50, 50, 20]);
    expect(chunk([])).toEqual([]);
  });

  it('shows cards in the order saved and drops ids the catalogue no longer returns', () => {
    const cards = [{ id: 'b' }, { id: 'a' }];
    expect(orderByIds(['a', 'x', 'b'], cards)).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('removes a saved id and puts a new one on top', () => {
    expect(toggledIds(['a', 'b'], 'a')).toEqual(['b']);
    expect(toggledIds(['a', 'b'], 'c')).toEqual(['c', 'a', 'b']);
  });

  it('explains a list that got shorter, and says nothing otherwise', () => {
    expect(noLongerOnSaleNote(5, 5)).toBeNull();
    expect(noLongerOnSaleNote(5, 4)).toBe('1 saved event is no longer on sale and is not shown.');
    expect(noLongerOnSaleNote(5, 2)).toBe(
      '3 saved events are no longer on sale and are not shown.',
    );
  });
});

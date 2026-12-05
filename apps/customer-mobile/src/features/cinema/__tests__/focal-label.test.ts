import { focalLabel, seatMapResponseSchema } from '../schema';

describe('focalLabel', () => {
  it('says Screen for a cinema and when the API sends no focal point', () => {
    expect(focalLabel({ kind: 'SCREEN' })).toBe('Screen');
    expect(focalLabel(null)).toBe('Screen');
    expect(focalLabel(undefined)).toBe('Screen');
  });

  it('says Stage for a theatre or concert layout, not Screen', () => {
    expect(focalLabel({ kind: 'STAGE_END' })).toBe('Stage');
    expect(focalLabel({ kind: 'STAGE_THRUST' })).toBe('Stage');
    expect(focalLabel({ kind: 'IN_THE_ROUND' })).toBe('Stage');
  });

  it('says Field for a field', () => {
    expect(focalLabel({ kind: 'FIELD' })).toBe('Field');
  });
});

describe('seat map focal parsing', () => {
  const base = { view: 'seats', sessionId: 's1', categories: [], sections: [] };

  it('reads the focal kind the API sends, ignoring its extra fields', () => {
    const parsed = seatMapResponseSchema.parse({
      ...base,
      focal: { kind: 'STAGE_END', label: 'STAGE', shape: [[0, 0]] },
    });
    expect(parsed.view === 'seats' && focalLabel(parsed.focal)).toBe('Stage');
  });

  it('still parses a response without a focal point (older API)', () => {
    const parsed = seatMapResponseSchema.parse(base);
    expect(parsed.view === 'seats' && focalLabel(parsed.focal)).toBe('Screen');
  });
});

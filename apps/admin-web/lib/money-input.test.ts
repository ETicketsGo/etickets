import { describe, expect, it } from 'vitest';
import { toMinor } from './money-input';

describe('toMinor', () => {
  it('reads an amount typed from a receipt', () => {
    expect(toMinor('5535')).toBe(553500);
    expect(toMinor('5,535.00')).toBe(553500);
    expect(toMinor('3203.8')).toBe(320380);
    expect(toMinor(' 0.07 ')).toBe(7);
  });
  it('refuses what is not an amount', () => {
    expect(toMinor('')).toBeNull();
    expect(toMinor('5535.001')).toBeNull();
    expect(toMinor('-5')).toBeNull();
    expect(toMinor('Rs 5535')).toBeNull();
  });
});

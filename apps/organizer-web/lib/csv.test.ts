import { describe, expect, it } from 'vitest';
import { minorAsDecimal, toCsv } from './csv';

describe('toCsv', () => {
  it('quotes commas, quotes and line breaks', () => {
    expect(
      toCsv(
        ['a', 'b'],
        [
          ['x,y', 'say "hi"'],
          ['line\nbreak', null],
        ],
      ),
    ).toBe('a,b\r\n"x,y","say ""hi"""\r\n"line\nbreak",\r\n');
  });

  it('never lets a text cell become a spreadsheet formula', () => {
    expect(toCsv(['c'], [['=HYPERLINK("x")'], ['+1'], ['-2+3'], ['@SUM(A1)']])).toBe(
      'c\r\n"\'=HYPERLINK(""x"")"\r\n\'+1\r\n\'-2+3\r\n\'@SUM(A1)\r\n',
    );
  });

  it('leaves real numbers alone, negative ones and decimal text included', () => {
    expect(toCsv(['n'], [[-5], [0], ['-10.50']])).toBe('n\r\n-5\r\n0\r\n-10.50\r\n');
  });
});

describe('minorAsDecimal', () => {
  it('writes minor units as a plain decimal', () => {
    expect(minorAsDecimal(25398)).toBe('253.98');
    expect(minorAsDecimal(5)).toBe('0.05');
    expect(minorAsDecimal(-1050)).toBe('-10.50');
    expect(minorAsDecimal(1200, 0)).toBe('1200');
  });
});

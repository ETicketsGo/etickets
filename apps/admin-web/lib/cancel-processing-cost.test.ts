import { describe, expect, it } from 'vitest';
import { processingCostBasisLine } from '@eticketsgo/web-kit';
import { adminProcessingCostLine } from './cancel-processing-cost';

describe('admin cancel dialog: processing fees the provider keeps', () => {
  const actual = {
    count: 2,
    totals: [{ currency: 'USD', amountMinor: 126 }],
    estimated: false,
    basis: { recorded: 2, lookedUp: 0, estimated: 0, noFee: 0 },
    estimateRates: [],
  };

  it('states the actual figure without calling it an estimate', () => {
    expect(adminProcessingCostLine(actual)).toBe(
      'Processing fees the payment provider keeps: $1.26 on 2 paid bookings.',
    );
    expect(processingCostBasisLine(actual)).toBeNull();
  });

  it('says "about" and gives the basis when any fee is estimated', () => {
    const cost = {
      ...actual,
      count: 1,
      totals: [{ currency: 'USD', amountMinor: 59 }],
      estimated: true,
      basis: { recorded: 0, lookedUp: 0, estimated: 1, noFee: 0 },
      estimateRates: ['Stripe 2.9% + 30c'],
    };
    expect(adminProcessingCostLine(cost)).toBe(
      'Processing fees the payment provider keeps: about $0.59 on 1 paid booking.',
    );
    expect(processingCostBasisLine(cost)).toBe(
      "All fees estimated from published rates (Stripe 2.9% + 30c). The final charge is the provider's actual fee.",
    );
  });

  it('says nothing when nothing is charged', () => {
    expect(adminProcessingCostLine({ count: 0, totals: [], estimated: false })).toBeNull();
    expect(adminProcessingCostLine(undefined)).toBeNull();
  });
});

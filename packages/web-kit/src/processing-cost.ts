import type { ProcessingCostPreview } from './api';

/**
 * Whether any processing fee in a cancel preview is an estimate (a published rate standing in for
 * the provider's actual fee). An older API without `basis` says so with `estimated` alone.
 */
export function processingCostIsEstimate(cost: ProcessingCostPreview | undefined): boolean {
  if (!cost || cost.count === 0) return false;
  return cost.basis ? cost.basis.estimated > 0 : cost.estimated;
}

/**
 * One short line saying which fees are estimated and on what basis, for the cancel dialogs.
 * Null when every fee is the provider's actual one: then nothing is called an estimate.
 */
export function processingCostBasisLine(cost: ProcessingCostPreview | undefined): string | null {
  if (!processingCostIsEstimate(cost)) return null;
  const rates = cost!.estimateRates?.length ? ` (${cost!.estimateRates.join('; ')})` : '';
  const which = cost!.basis
    ? `${cost!.basis.estimated === cost!.count ? 'All' : `${cost!.basis.estimated} of ${cost!.count}`} fees estimated`
    : 'Fees estimated';
  return `${which} from published rates${rates}. The final charge is the provider's actual fee.`;
}

import type {
  FinanceCurrencyGroupDto,
  FinanceWarningDto,
  OrganizerAnalytics,
  PayoutSummaryCurrency,
  UnifiedFinanceDto,
} from '@eticketsgo/web-kit';

/**
 * How Finance should be PRESENTED. Not what it means - the server decided that.
 *
 * ── WHY THIS IS A PURE FUNCTION AND NOT JSX ────────────────────────────────────────
 * Every claim worth testing on a money page is a decision made here: whether a figure appears at
 * all, whether a historical gap reads as a warning or an emergency, which fees are shown as
 * deductions. Keeping those in a component would mean the only way to check "a failed request
 * never shows a zero" is to render a tree, and this console has no renderer in its test setup.
 *
 * ── THE RULE THIS EXISTS TO ENFORCE ────────────────────────────────────────────────
 * Three different situations must never look the same:
 *
 *   UNAVAILABLE   the request failed. We do not know what the organizer has.
 *   NO_RECORDS    the request succeeded and there is genuinely nothing yet.
 *   RECORDS       there are records - and one of them may legitimately be zero.
 *
 * A zero is a FACT about money. "We could not load it" and "there is nothing yet" are not facts
 * about money at all, and rendering either as a currency figure tells an organizer something
 * false. So `amountsShown` is false for both, and no view carries a figure it cannot support.
 *
 * ── IT RECALCULATES NOTHING ────────────────────────────────────────────────────────
 * Every amount is passed through from the server. Deductions come from `deducted`, never from
 * summing fee lines. The frontend presents Finance; it does not become a second financial engine.
 */

export type FinanceLoad =
  | { kind: 'LOADING' }
  /** The request failed. `reason` is for support, never shown as a money figure. */
  | { kind: 'FAILED'; reason?: string }
  | { kind: 'LOADED'; data: UnifiedFinanceDto };

export type FinanceViewKind = 'LOADING' | 'UNAVAILABLE' | 'NO_RECORDS' | 'RECORDS';

/** One warning, translated out of our vocabulary into something an organizer can act on. */
export interface FinanceNoticeView {
  /** `info` is a limitation of old records. `attention` is something somebody must look at. */
  tone: 'info' | 'attention';
  message: string;
}

export interface FinanceFeeView {
  key: string;
  amountMinor: number;
  /** True when it came out of the organizer's money. Drives the wording, not a colour. */
  deducted: boolean;
}

export interface FinanceCurrencyView {
  currency: string;
  /** Null where the server could not prove the concept. NEVER 0 as a stand-in. */
  entitlementMinor: number;
  paidMinor: number;
  pendingMinor: number;
  attentionMinor: number;
  deductedFeesMinor: number | null;
  refundsMinor: number | null;
  movement: { transferredOutMinor: number; recoveredMinor: number; stillOutMinor: number } | null;
  notices: FinanceNoticeView[];
  entryCount: number;
}

export interface FinanceView {
  kind: FinanceViewKind;
  heading: string;
  explanation: string;
  /**
   * Whether this view may display money at all.
   *
   * False for LOADING, UNAVAILABLE and NO_RECORDS. A screen that shows a currency figure while
   * this is false is showing a number the server did not give it.
   */
  amountsShown: boolean;
  currencies: FinanceCurrencyView[];
}

/**
 * Warnings in organizer language.
 *
 * `UNKNOWN_LEGACY` and `DEDUCTION_DETAIL_UNAVAILABLE` are our words for "this record predates the
 * detail we now keep". An organizer reading an enum name learns nothing, so the vocabulary stops
 * here. Tone follows the server's category rather than being guessed per code: a historical gap
 * is not an emergency, and showing it as one teaches people to ignore the real ones.
 */
function notice(warning: FinanceWarningDto): FinanceNoticeView {
  const tone = warning.category === 'FINANCIAL_INTEGRITY' ? 'attention' : 'info';
  switch (warning.code) {
    case 'EVENT_ATTRIBUTION_UNAVAILABLE':
      return {
        tone,
        message:
          'Some older payouts do not record which events they covered, so they are shown at the organisation level only.',
      };
    case 'DEDUCTION_DETAIL_UNAVAILABLE':
      return {
        tone,
        message:
          'Some older payouts do not record their fee breakdown. The amounts paid are correct; only the breakdown is unavailable.',
      };
    case 'EVIDENCE_DISAGREEMENT':
      return {
        tone,
        message:
          'We found a record whose figures do not add up and are checking it. Nothing has been changed.',
      };
    case 'DOUBLE_CLAIM':
      return {
        tone,
        message: 'An event appears in two payment routes at once. We are checking it.',
      };
    case 'NEEDS_RECONCILIATION':
      return {
        tone,
        message: 'We are still confirming a refund or reversal with the payment provider.',
      };
    case 'MOVEMENT_DETAIL_UNAVAILABLE':
      /*
        The money is real and the amount owed is right; what we cannot show is the movement -
        how much was sent and how much came back. Saying "we do not have a record" is honest.
        Showing zeroes would say the provider never sent anything.
      */
      return {
        tone,
        message:
          'We do not have a record of what your provider sent and returned for these events. The amounts owed to you are still correct.',
      };
  }
}

function currencyView(group: FinanceCurrencyGroupDto): FinanceCurrencyView {
  return {
    currency: group.currency,
    // Passed through. Not recomputed, not re-derived from entries.
    entitlementMinor: group.summary.entitlementMinor,
    paidMinor: group.summary.paidMinor,
    pendingMinor: group.summary.pendingMinor,
    attentionMinor: group.summary.attentionMinor,
    /*
      Null rather than 0 where the server omitted it. The server omits these when NO record in
      this currency proves the concept, so a 0 here would be the UI inventing a fact.
    */
    deductedFeesMinor: group.summary.deductedFeesMinor ?? null,
    refundsMinor: group.summary.refundsMinor ?? null,
    movement: group.summary.movement ?? null,
    notices: group.warnings.map(notice),
    entryCount: group.entries.length,
  };
}

/** What the Finance page should show, for each of the four situations it can be in. */
export function financeView(load: FinanceLoad): FinanceView {
  if (load.kind === 'LOADING') {
    return {
      kind: 'LOADING',
      heading: 'Loading your finances',
      explanation: '',
      amountsShown: false,
      currencies: [],
    };
  }

  if (load.kind === 'FAILED') {
    /*
      THE CASE THIS FILE EXISTS FOR. A failed request must never render as a figure. An organizer
      who sees a confident zero has been told their money is gone; an organizer who sees "we could
      not load this" has been told the truth and can retry.
    */
    return {
      kind: 'UNAVAILABLE',
      heading: 'We could not load your finances',
      explanation: 'This is a problem at our end, not a change to your money. Please try again.',
      amountsShown: false,
      currencies: [],
    };
  }

  if (load.data.currencies.length === 0) {
    /*
      Succeeded, and there is genuinely nothing. Distinct from a failure, and still not a zero:
      "no records yet" is a different sentence from "you are owed nothing", and only the first is
      supported by an empty result.
    */
    return {
      kind: 'NO_RECORDS',
      heading: 'No finances yet',
      explanation: 'Once you sell tickets and a payment lands, your money appears here.',
      amountsShown: false,
      currencies: [],
    };
  }

  return {
    kind: 'RECORDS',
    heading: 'Your finances',
    explanation: '',
    amountsShown: true,
    // One section per currency. Never combined - see UnifiedFinanceDto.
    currencies: load.data.currencies.map(currencyView),
  };
}

/**
 * The fee lines of one entry, split by whether they were actually taken out.
 *
 * Exists so a component never has to decide. Summing every line and subtracting it from gross is
 * the plausible-looking mistake: booking and payment fees are borne by the customer on top of the
 * ticket price, so including them understates what the organizer is owed.
 */
export function splitFees(fees: FinanceFeeView[] | undefined): {
  deducted: FinanceFeeView[];
  reported: FinanceFeeView[];
  deductedTotalMinor: number;
} {
  const all = fees ?? [];
  const deducted = all.filter((f) => f.deducted);
  return {
    deducted,
    reported: all.filter((f) => !f.deducted),
    deductedTotalMinor: deducted.reduce((t, f) => t + f.amountMinor, 0),
  };
}

/**
 * One currency's provider-settled figures, ready to render.
 *
 * ── WHY THIS IS NOT IN THE COMPONENT ───────────────────────────────────────────────
 * Every decision worth testing is here: which currencies have a provider route at all, which
 * figures the route can support, and when a dash must appear instead of a number. In JSX none of
 * it is checkable without a renderer this console does not have in its test setup.
 *
 * Nothing is computed. `entitlementMinor` and the movement figures are fields from the certified
 * per-route subtotal, which the server provides precisely so no component adds money up.
 */
export interface ProviderSectionView {
  currency: string;
  /** What these events earned the organizer. Always present on a route that exists. */
  entitlementMinor: number;
  /** Null where the route reports no movement - NOT zero. */
  transferredOutMinor: number | null;
  recoveredMinor: number | null;
  stillOutMinor: number | null;
  /** Refund ACCOUNTING. Null when unproven. Never "money taken back". */
  refundsMinor: number | null;
}

/** A currency's notices, kept with the currency they describe. */
export interface CurrencyNoticesView {
  currency: string;
  notices: FinanceNoticeView[];
}

/**
 * Every currency's notices, for ONE render site on the page.
 *
 * ── WHY THIS IS NOT PART OF THE PROVIDER SECTION ───────────────────────────────────────
 * It used to be, and that was wrong twice over. A warning is a fact about a CURRENCY, not about
 * a settlement route: `DEDUCTION_DETAIL_UNAVAILABLE` is raised by old PAYOUTS, so rendering it
 * under "Settled by your payment provider" told the organizer their provider money had a problem
 * it did not have.
 *
 * Worse, the provider section renders nothing at all for an organization with no provider route -
 * which is most of them - so the notice silently disappeared and the page presented an admittedly
 * incomplete breakdown as if it were complete. A limitation that hides itself is the failure this
 * whole read model exists to prevent.
 *
 * Currencies with nothing to say are dropped, so a caller never renders an empty notice block.
 */
export function currencyNotices(load: FinanceLoad): CurrencyNoticesView[] {
  if (load.kind !== 'LOADED') return [];
  return financeView(load)
    .currencies.filter((c) => c.notices.length > 0)
    .map((c) => ({ currency: c.currency, notices: c.notices }));
}

/**
 * The provider-settled sections, one per currency that has a provider route.
 *
 * Empty when the organization settles entirely through the platform ledger, so a screen can show
 * nothing at all rather than a section full of dashes about a route it does not use.
 *
 * Returns empty for LOADING and FAILED too: those are not "no provider money", and a caller must
 * render its own loading or failure state rather than an absence that looks like an answer.
 *
 * Reads `providerRoute`, NOT the PROVIDER path. The path also holds settlements that have moved
 * nothing - one exists for every event with an online payment, payment account or not - and the
 * ladder above already counts that revenue as held or payable. Showing the path here put the seed
 * organizer's Rs 14,040 on the page twice, the second time as "not part of the figures above".
 */
export function providerSections(load: FinanceLoad): ProviderSectionView[] {
  if (load.kind !== 'LOADED') return [];

  return load.data.currencies.flatMap((group) => {
    const provider = group.providerRoute;
    if (provider === undefined) return [];
    return [
      {
        currency: group.currency,
        entitlementMinor: provider.entitlementMinor,
        transferredOutMinor: provider.movement?.transferredOutMinor ?? null,
        recoveredMinor: provider.movement?.recoveredMinor ?? null,
        stillOutMinor: provider.movement?.stillOutMinor ?? null,
        refundsMinor: provider.refundsMinor ?? null,
      },
    ];
  });
}

/** One line of the Overview bridge. `negative` lines come off; the sign is drawn, not computed. */
export interface BridgeLine {
  label: string;
  amountMinor: number;
  negative?: boolean;
}

/** How one currency's Overview sales reach the buckets on this page. Every figure is a field. */
export interface OverviewBridgeView {
  currency: string;
  /** From the Overview's own source: gross, then what came off it. */
  sold: BridgeLine[];
  /** The Overview's sales after refunds and the organizer's platform fee (analytics `netMinor`). */
  afterMinor: number;
  /** Where that money is now, from the payout ledger. */
  where: BridgeLine[];
  /** Discounts the ledger takes off when a show is paid out. Null when there were none. */
  discountMinor: number | null;
  /**
   * Booking and payment fees that refunds gave back to buyers. Never part of gross, so not taken
   * off it; named so "Refunded to buyers" elsewhere still matches. Null when there were none.
   */
  feesReturnedMinor: number | null;
}

/**
 * The bridge from the Overview's "Gross sales" to the figures on Finance.
 *
 * ── WHY IT EXISTS ──────────────────────────────────────────────────────────────────
 * The owner could not reconcile the two screens: Overview said gross Rs 23,281; Finance said held,
 * ready and in a payout, and the gap had no name. It is three things, each already a server
 * figure - refunds and the platform fee (on the Overview's side), and sales the payout ledger
 * never pays out: a cancelled event's sales, owed back to buyers, and cash taken at the venue.
 *
 * Nothing is added up here. Each line is a field from `/analytics/organizer` or
 * `/payouts/summary`, so the bridge cannot become a second opinion about money. A reader who adds
 * the right-hand lines gets the left-hand result; the page names the cases where they would not
 * (discounts, and money a payment provider pays directly).
 *
 * Null when either side cannot support it: no sales in this currency on the Overview's side (or a
 * role that is not shown sales), or an API too old to send `cancelled`, `cash` and
 * `feeNotDeducted` - without them the gap would be back, unexplained.
 *
 * ── WHY "REFUNDED" IS THE TICKET MONEY ONLY (G1) ──────────────────────────────────
 * QA showed the two sides Rs 69.64 apart, then Rs 96.94 after one more cancellation. It was
 * exactly the booking and payment fees that cancellation refunds return to buyers: the left side
 * took whole refunds off a gross that never held those fees, while the buckets take off only the
 * organizer's share. And "Cash you took at the venue" counted cash bookings cancelled since, one
 * of them already handed back. Now the left side takes off the organizer's share of refunds and
 * any cash handed back, the fees returned are named under the table, and cash still owed back is
 * its own line. Every one is still a server field; an API older than them gets no bridge.
 */
export function overviewBridge(
  analytics: OrganizerAnalytics | undefined,
  row: PayoutSummaryCurrency,
): OverviewBridgeView | null {
  const revenue = analytics?.revenue?.find((r) => r.currency === row.currency);
  if (revenue === undefined || revenue.grossMinor === 0) return null;
  if (
    row.cancelled === undefined ||
    row.cash === undefined ||
    row.cashToReturn === undefined ||
    row.feeNotDeducted === undefined ||
    revenue.refundedSalesMinor === undefined ||
    revenue.refundedOutsideSalesMinor === undefined ||
    revenue.cashGivenBackMinor === undefined
  ) {
    return null;
  }

  const where: BridgeLine[] = [
    { label: 'Held until shows finish', amountMinor: row.held },
    { label: 'Ready to pay out now', amountMinor: row.net },
    { label: 'In a payout, not sent', amountMinor: row.pending },
    { label: 'Paid to you', amountMinor: row.paid },
  ];
  // Shown only when there is some: a zero line for a situation the organizer is not in is noise.
  if (row.cancelled !== 0) {
    where.push({
      label: 'Sales of cancelled events, to refund to buyers',
      amountMinor: row.cancelled,
    });
  }
  if (row.cash !== 0) {
    where.push({ label: 'Cash you took at the venue', amountMinor: row.cash });
  }
  if (row.cashToReturn !== 0) {
    where.push({
      label: 'Cash to give back for cancelled shows',
      amountMinor: row.cashToReturn,
    });
  }
  // Held, cancelled and cash are stated before the fee; the Overview's figure is after it.
  if (row.feeNotDeducted !== 0) {
    where.push({
      label: 'Less your platform fee on held, cancelled and cash sales',
      amountMinor: row.feeNotDeducted,
      negative: true,
    });
  }

  const sold: BridgeLine[] = [
    { label: 'Gross sales on your Overview', amountMinor: revenue.grossMinor },
    {
      label: 'Ticket money refunded to buyers',
      amountMinor: revenue.refundedSalesMinor,
      negative: true,
    },
  ];
  /*
    The provider's fee on payments whose cancellation the organizer bears (they cancelled, or an
    admin cancelled because of them): the buyer got everything back and the provider kept its fee. Named on its own so
    it is never read as ticket money or as our platform fee. Absent from an older API: zero.
  */
  if ((revenue.cancellationProcessingMinor ?? 0) !== 0) {
    sold.push({
      label: 'Payment processing on cancelled bookings',
      amountMinor: revenue.cancellationProcessingMinor ?? 0,
      negative: true,
    });
  }
  if (revenue.cashGivenBackMinor !== 0) {
    sold.push({
      label: 'Cash given back at the venue',
      amountMinor: revenue.cashGivenBackMinor,
      negative: true,
    });
  }
  sold.push({
    label: 'Your platform fee',
    amountMinor: revenue.organizerFeesMinor,
    negative: true,
  });

  return {
    currency: row.currency,
    sold,
    afterMinor: revenue.netMinor,
    where,
    discountMinor: revenue.discountMinor > 0 ? revenue.discountMinor : null,
    feesReturnedMinor:
      revenue.refundedOutsideSalesMinor > 0 ? revenue.refundedOutsideSalesMinor : null,
  };
}

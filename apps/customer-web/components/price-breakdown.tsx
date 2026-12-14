'use client';

import { Fragment, createContext, useContext, useId, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useFormat } from '@/lib/format';
import { useTranslations } from 'next-intl';
import {
  platformFeeTerms,
  priceBreakdown,
  moneyFractionDigits,
  type PlatformFeeBreakdown,
  type BreakdownRow,
  type BreakdownTaxLine,
  type FeeGroup,
  type FeeTaxPart,
} from '@eticketsgo/web-kit';

/**
 * What the buyer will actually be charged, itemised, before they commit to anything.
 *
 * ── WHY THIS IS A COMPONENT AND NOT A BLOCK OF JSX IN ONE PAGE ─────────────────────
 * It was a block of JSX in one page. The seat-picking screen got a real breakdown; the
 * ordinary event page — which is most of what this platform sells — kept the line
 * "Transparent fees shown on the next step", which is an apology for showing somebody a
 * number that is not what they will pay. On QA that gap was ₹998 advertised against
 * ₹1,033.26 payable: a booking fee and a payment fee the buyer met one screen later.
 *
 * Two screens showing the same money in two ways is how they come to disagree, so there is
 * one of these now, and the event page, seat map, payment, confirmation and booking details
 * all use it.
 *
 * ── WHERE THE NUMBERS COME FROM ────────────────────────────────────────────────────
 * `POST /bookings/quote`, which prices the cart with the same code the booking itself uses
 * and holds nothing — or the booking's own snapshot once it exists. A breakdown computed on
 * the client would be a second implementation of fee tiers and tax, and the first time the
 * two disagreed the customer would be the one to find out.
 *
 * The currency comes from the quote rather than from a default. `money()` falls back to INR
 * when it is not told otherwise, so a total rendered without it is correct only for as long
 * as every event is priced in rupees.
 */
export interface QuotedFees {
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  bookingFeeMinor: number;
  paymentFeeMinor: number;
  /** The customer's fees all-in. Falls back to booking + payment fee on an older API. */
  customerFeeInclusiveMinor?: number;
  customerFeeMinor?: number;
  /** The combined rate on the fees — 1800 for 18%, 0 when untaxed. */
  feeTaxRateBasisPoints?: number;
  feeTaxMinor?: number;
  /** A statutory per-ticket charge; disclosed with the tickets when it is already included. */
  maintenanceMinor?: number;
  maintenanceTreatment?:
    'NOT_APPLICABLE' | 'INCLUDED_IN_TICKET_PRICE' | 'ADDED_TO_TICKET_PRICE' | 'UNCONFIRMED';
  taxLines?: {
    label: string;
    rateBasisPoints: number;
    amountMinor: number;
    /** What the line was levied on. Absent on an older API, which lists everything. */
    basis?: 'TICKETS' | 'FEES' | 'TICKETS_AND_FEES';
    /** Whether the tax was already inside the price rather than added to it. */
    inclusive?: boolean;
  }[];
  totalMinor: number;
  /** How a per-ticket platform fee (COMBINED or FIXED_PER_TICKET) was worked out, if one did. */
  platformFeeBreakdown?: PlatformFeeBreakdown | null;
}

/** A tax rate reads as a percentage, and only carries decimals when it has them. */
function ratePercent(basisPoints: number): string {
  return (basisPoints / 100).toFixed(basisPoints % 100 === 0 ? 0 : 2);
}

/** The fee rows. They are always the last rows, together, and are drawn as their fee groups. */
const FEE_KINDS: ReadonlySet<BreakdownRow['kind']> = new Set([
  'paymentFee',
  'platformFee',
  'feeTax',
]);

/** GST components an Indian invoice names in full. Anything else keeps the label it was given. */
const GST_NAMES = {
  IGST: 'taxNameIGST',
  CGST: 'taxNameCGST',
  SGST: 'taxNameSGST',
  UTGST: 'taxNameUTGST',
} as const;

/*
  ── ONE APPEARANCE ───────────────────────────────────────────────────────────────────
  The breakdown had two: the old system's classes and a `brand` opt-in for the booking flow.
  Every page that shows it (the event and seat pages, Review & pay, the confirmation, the guest
  booking and the account's booking details) is on the brand layer now, and each one passed
  `brand`, so the old look had no caller left and went. Class names only - every row, every
  amount and the order they are drawn in are the code they always were.

  Brand classes resolve only inside `data-brand`; every caller is inside one.
*/
const STYLES = {
  text: 'text-brand-ui',
  small: 'text-brand-meta',
  label: 'text-brand-ink-2',
  muted: 'text-brand-ink-3',
  value: 'text-brand-ink',
  valueMuted: 'text-brand-ink-2',
  toggle:
    'inline-flex min-h-6 items-center rounded-sm text-brand-meta font-medium text-brand-ink underline decoration-brand-line-strong underline-offset-4 hover:text-brand-gold-text hover:decoration-brand-gold-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus focus-visible:ring-offset-2',
  groupToggle:
    'inline-flex items-center gap-1 rounded-sm text-left text-brand-ink-2 hover:text-brand-gold-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-focus focus-visible:ring-offset-2',
  panel: 'mt-1 space-y-1 border-l-2 border-brand-line pl-3',
  rule: 'border-brand-line',
  total: 'font-brand-text text-brand-figure-sm tabular-nums text-brand-ink',
  totalLabel: 'text-brand-ui text-brand-ink-2',
} as const;
type Styles = { [K in keyof typeof STYLES]: string };
/** The reservation card's total: small caps beside a figure-size amount. */
const RESERVATION_STYLES: Styles = {
  ...STYLES,
  totalLabel: 'text-brand-eyebrow uppercase text-brand-ink-2',
  total: 'font-brand-display text-brand-figure tabular-nums text-brand-ink',
};
const StyleContext = createContext<Styles>(STYLES);

function Line({
  label,
  value,
  muted,
  hint,
  row,
}: {
  label: string;
  value: string;
  muted?: boolean;
  hint?: string;
  /**
   * A row of the breakdown proper — one of the amounts that add up to the total — rather than a
   * detail listed under one. Marked, so a check that the rows foot never counts a detail twice.
   */
  row?: boolean;
}) {
  const s = useContext(StyleContext);
  return (
    <div
      data-testid={row ? 'price-row' : undefined}
      className={`flex items-start justify-between gap-4 ${muted ? s.small : s.text}`}
    >
      <span className={muted ? s.muted : s.label}>
        <span>{label}</span>
        {hint ? <span className={`block ${s.small} ${s.muted}`}>{hint}</span> : null}
      </span>
      <span className={`tabular-nums ${muted ? s.valueMuted : s.value}`}>{value}</span>
    </div>
  );
}

/**
 * The tickets, and the tax already inside their price.
 *
 * ── WHY THE TAX LIVES HERE, FOLDED ─────────────────────────────────────────────────
 * It sat below the total as "Includes CGST (9%) ₹38.06". Correct, and still read as a
 * charge: it was the last money on the screen, after the number the buyer was agreeing to.
 * Reported from QA — it belongs with the ticket price it is part of, and a buyer who wants it
 * can open it.
 *
 * Closed by default: the ticket price already contains it, so it changes nothing about what
 * is paid. The panel stays in the DOM, hidden, so its toggle always points at something real.
 */
function TicketsLine({
  label,
  value,
  included,
  includedMaintenanceMinor,
  currency,
  digits,
}: {
  label: string;
  value: string;
  included: BreakdownTaxLine[];
  includedMaintenanceMinor: number;
  currency?: string;
  digits?: number;
}) {
  const t = useTranslations('storefront.event');
  const s = useContext(StyleContext);
  const { money } = useFormat();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const hasDetail = included.length > 0 || includedMaintenanceMinor > 0;
  /*
    The amount, on the closed control. "Tax details" alone read as though no tax was shown at
    all — reported as "not showing GST details" — so the total inside the ticket price is on
    the button itself and the per-rate lines are one tap away.
  */
  const includedTotal = included.reduce((sum, tax) => sum + tax.amountMinor, 0);
  const summaryKey =
    included.length > 0 && included.every((tax) => /GST/i.test(tax.label))
      ? 'gstIncludedSummary'
      : 'taxIncludedSummary';

  return (
    <div>
      <div data-testid="price-row" className={`flex items-center justify-between gap-4 ${s.text}`}>
        <span className={`flex flex-wrap items-center gap-x-2 ${s.label}`}>
          <span>{label}</span>
          {hasDetail && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              aria-controls={panelId}
              className={s.toggle}
            >
              {open
                ? t('taxDetailsHide')
                : includedTotal > 0
                  ? t(summaryKey, { amount: money(includedTotal, currency, undefined, digits) })
                  : t('taxDetailsShow')}
            </button>
          )}
        </span>
        <span className={`tabular-nums ${s.value}`}>{value}</span>
      </div>
      {hasDetail && (
        <div id={panelId} hidden={!open} data-testid="included-tax" className={s.panel}>
          {included.map((tax) => (
            <Line
              key={`incl-${tax.label}-${tax.rateBasisPoints}`}
              muted
              label={t('taxIncluded', {
                label: tax.label,
                rate: `${ratePercent(tax.rateBasisPoints)}%`,
              })}
              value={money(tax.amountMinor, currency, undefined, digits)}
            />
          ))}
          {includedMaintenanceMinor > 0 && (
            <Line
              muted
              label={t('maintenanceIncluded')}
              value={money(includedMaintenanceMinor, currency, undefined, digits)}
            />
          )}
          <p className={`${s.small} ${s.muted}`}>{t('taxIncludedNote')}</p>
        </div>
      )}
    </div>
  );
}

/**
 * One fee as a line of its own, opening to its base amount and the GST charged on it.
 *
 * ── WHY TWO LINES, EACH THAT OPENS ─────────────────────────────────────────────────
 * The fees were one "Convenience fees" line with payment processing and the platform fee both
 * inside it, after BookMyShow's "Convenience fees" over "Base Amount" and "Integrated GST (IGST)
 * @ 18%". Reported by the owner as the two shown together again: they had asked for them apart,
 * because payment processing is what the card or UPI network charges, and a heading over both
 * reads as money the platform keeps. So payment processing and convenience fees are each their
 * own line, and each opens the way BookMyShow's does — the base amount, then every GST line by
 * the name the invoice gives it, at this fee's own share.
 *
 * Open by default. Hidden GST was the complaint that started this ("not showing GST details");
 * a buyer who has seen it can close it. A fee with no tax on it has nothing to open.
 */
function FeeGroupLine({
  group,
  currency,
  digits,
  terms,
}: {
  group: FeeGroup;
  currency?: string;
  digits?: number;
  /** A per-ticket platform fee's terms (COMBINED or FIXED_PER_TICKET), under its line. */
  terms?: ReturnType<typeof platformFeeTerms>;
}) {
  const t = useTranslations('storefront.event');
  const s = useContext(StyleContext);
  const { money } = useFormat();
  const [open, setOpen] = useState(true);
  const panelId = useId();
  const format = (minor: number) => money(minor, currency, undefined, digits);
  const label = group.kind === 'paymentFee' ? t('feePaymentPart') : t('convenienceFees');
  const hint =
    group.kind === 'paymentFee'
      ? t('paymentFeeHint')
      : terms?.type === 'COMBINED'
        ? t('combinedFeeHint', {
            percent: terms.percent,
            amount: money(terms.fixedPerTicketMinor, currency),
            count: terms.ticketCount,
          })
        : terms?.type === 'FIXED_PER_TICKET'
          ? t('fixedPerTicketFeeHint', {
              amount: money(terms.fixedPerTicketMinor, currency),
              count: terms.ticketCount,
            })
          : undefined;

  const taxLabel = (tax: FeeTaxPart) => {
    const rate = `${ratePercent(tax.rateBasisPoints)}%`;
    if (tax.label === null) {
      return tax.rateBasisPoints > 0 ? t('feeTaxPart', { rate }) : t('feeTaxNoRate');
    }
    const code = tax.label.trim().toUpperCase();
    const name = code in GST_NAMES ? t(GST_NAMES[code as keyof typeof GST_NAMES]) : tax.label;
    return t('feeTaxLine', { name, rate });
  };

  if (group.taxLines.length === 0) {
    return <Line row label={label} hint={hint} value={format(group.totalMinor)} />;
  }

  return (
    <div>
      <div data-testid="price-row" className={`flex items-start justify-between gap-4 ${s.text}`}>
        <span className={s.label}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={panelId}
            className={s.groupToggle}
          >
            {label}
            {open ? (
              <ChevronUp className="h-4 w-4" aria-hidden />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden />
            )}
          </button>
          {hint ? <span className={`block ${s.small} ${s.muted}`}>{hint}</span> : null}
        </span>
        <span className={`tabular-nums ${s.value}`}>{format(group.totalMinor)}</span>
      </div>
      <div
        id={panelId}
        hidden={!open}
        data-testid={`fee-details-${group.kind}`}
        className={s.panel}
      >
        <Line muted label={t('feeBaseAmount')} value={format(group.baseMinor)} />
        {group.taxLines.map((tax) => (
          <Line
            key={`fee-tax-${tax.label ?? 'combined'}-${tax.rateBasisPoints}`}
            muted
            label={taxLabel(tax)}
            value={format(tax.amountMinor)}
          />
        ))}
      </div>
    </div>
  );
}

export function PriceBreakdown({
  quote,
  /** Shown in place of the total while a fresh quote is in flight. */
  loading = false,
  /** The total to show before any quote exists — the bare ticket subtotal. */
  fallbackTotalMinor,
  /** Overrides the total's label, e.g. "Total (2 seats)". */
  totalLabel,
  /** Told to the buyer when there is nothing to price yet. */
  emptyNote,
  /** A free event has no money to break down; the caller says so rather than us guessing. */
  free = false,
  /**
   * What to price in before a quote exists.
   *
   * ── WHY THIS IS A PROP AND NOT A DEFAULT ───────────────────────────────────────────
   * The currency came from the quote alone, so an empty cart had none — and `money()` falls
   * back to INR when it is not told otherwise. A seat map for a cinema in Boise therefore
   * opened on "Total (0 seats) ₹0", switched to dollars the moment a seat was picked, and
   * switched back the moment the last one was removed.
   */
  fallbackCurrency,
  /**
   * Replaces "this is the final price" once a quote exists; `null` shows nothing.
   *
   * That sentence is a promise about money not yet taken. On a confirmation, where the money
   * HAS been taken, it answers a question nobody is asking.
   */
  note,
  /**
   * Decimals for the whole card, when this breakdown is not the whole card.
   *
   * Left off, the breakdown decides from its own amounts, which is right when it stands alone.
   * A caller that prints money of its own ABOVE it - the guest confirmation lists each ticket
   * line - has to decide for both, or the card prints "Standing x1  Rs 200" directly above
   * "Tickets  Rs 200.00" and the same figure appears twice in two shapes. The caller passes
   * `moneyFractionDigits` over everything the card shows, and both halves use that answer.
   */
  fractionDigits,
  /**
   * The event page's reservation card (owner design 2026-10-19): the total's label in small caps
   * and its amount at figure size. Class names only - every row and amount is the same. Opt-in,
   * so the seat page, Review & pay and the confirmation are drawn exactly as before.
   */
  tone,
  /**
   * Names the tickets row - "2 x VIP" - where the caller knows the row is exactly that. The
   * amount is still the quote's own; only the words beside it change. Left off, "Tickets".
   */
  ticketsLabel,
}: {
  quote?: QuotedFees | null;
  loading?: boolean;
  /**
   * The total to show until a quote arrives (or if it fails). `null`: there is no honest figure
   * yet - an all-in market whose cart holds items with no all-in price (#785) - and the total
   * reads "-" rather than a number lower than the checkout will charge.
   */
  fallbackTotalMinor?: number | null;
  totalLabel?: string;
  emptyNote?: string;
  free?: boolean;
  fallbackCurrency?: string;
  note?: string | null;
  fractionDigits?: number;
  tone?: 'reservation';
  ticketsLabel?: string;
}) {
  const s = tone === 'reservation' ? RESERVATION_STYLES : STYLES;
  return (
    <StyleContext.Provider value={s}>
      <Breakdown
        {...{
          quote,
          loading,
          fallbackTotalMinor,
          totalLabel,
          emptyNote,
          free,
          fallbackCurrency,
          note,
          fractionDigits,
          ticketsLabel,
        }}
      />
    </StyleContext.Provider>
  );
}

function Breakdown({
  quote,
  loading,
  fallbackTotalMinor,
  totalLabel,
  emptyNote,
  free,
  fallbackCurrency,
  note,
  fractionDigits,
  ticketsLabel,
}: {
  quote?: QuotedFees | null;
  loading: boolean;
  /**
   * The total to show until a quote arrives (or if it fails). `null`: there is no honest figure
   * yet - an all-in market whose cart holds items with no all-in price (#785) - and the total
   * reads "-" rather than a number lower than the checkout will charge.
   */
  fallbackTotalMinor?: number | null;
  totalLabel?: string;
  emptyNote?: string;
  free: boolean;
  fallbackCurrency?: string;
  note?: string | null;
  fractionDigits?: number;
  ticketsLabel?: string;
}) {
  const t = useTranslations('storefront.event');
  const s = useContext(StyleContext);
  const { money } = useFormat();
  // The quote still wins whenever there is one: it is what the buyer will be charged in.
  const currency = quote?.currency ?? fallbackCurrency;

  /*
    The arithmetic lives in `@eticketsgo/web-kit` and is unit-tested there, because the one
    thing this component must never get wrong is a number. The rule it enforces: the rows
    rendered above the total add up to the total.
  */
  const breakdown = quote ? priceBreakdown(quote) : null;
  // "3% + Rs 5.00 per ticket" or "Rs 5.00 per ticket, for 3 tickets" under the platform fee,
  // only when it explains that number exactly.
  const feeTerms = quote ? platformFeeTerms(quote) : null;

  /*
    One number of decimals for the whole breakdown, decided from the amounts in it.

    Deciding per row prints "₹300" above "₹55.22", where the decimal points do not line up
    and the first row reads as a different kind of number from the second.
  */
  /*
    The fee groups count too: their GST shares can carry paise the rows do not — ₹25 + ₹25 of
    fees with ₹9 of GST are whole-rupee rows, but each fee's ₹4.50 share is not, and deciding
    from the rows alone would print it as "₹5".
  */
  const digits =
    fractionDigits !== undefined
      ? fractionDigits
      : breakdown
        ? moneyFractionDigits(
            [
              ...breakdown.rows.map((r) => r.amountMinor),
              ...breakdown.feeGroups.flatMap((g) => [
                g.totalMinor,
                g.baseMinor,
                ...g.taxLines.map((t) => t.amountMinor),
              ]),
              // The GST inside the ticket price is printed too ("Includes Rs 45.76 GST"). Left out,
              // a whole-rupee order deciding "no decimals" rounded it to Rs 46 where the payment
              // page, which counts it, showed Rs 45.76.
              ...breakdown.includedTax.map((t) => t.amountMinor),
              breakdown.includedMaintenanceMinor,
              breakdown.totalMinor,
            ],
            currency,
          )
        : undefined;

  if (free) {
    return (
      <div className={`border-t ${s.rule} pt-4`}>
        <div className="flex items-center justify-between">
          <span className={s.totalLabel}>{totalLabel ?? t('total')}</span>
          <span className={s.total}>{t('freeLabel')}</span>
        </div>
        <p className={`mt-1 ${s.small} ${s.muted}`}>{t('freeNote')}</p>
      </div>
    );
  }

  return (
    <div className={`border-t ${s.rule} pt-4`}>
      {breakdown ? (
        <div className="space-y-1" data-testid="price-breakdown">
          {breakdown.rows.map((row, index) => {
            const value =
              row.amountMinor < 0
                ? `- ${money(-row.amountMinor, currency, undefined, digits)}`
                : money(row.amountMinor, currency, undefined, digits);
            const key = `${row.kind}-${row.label ?? ''}-${row.rateBasisPoints ?? ''}`;

            if (row.kind === 'tickets') {
              return (
                <TicketsLine
                  key={key}
                  label={ticketsLabel ?? t('lineTickets')}
                  value={value}
                  included={breakdown.includedTax}
                  includedMaintenanceMinor={breakdown.includedMaintenanceMinor}
                  currency={currency}
                  digits={digits}
                />
              );
            }
            /*
              The fee rows arrive together, last. They are drawn once, at the first of them, as
              the fee groups — payment processing, then convenience fees, each with its own GST —
              whose totals are exactly those rows, so what is drawn still foots.
            */
            if (FEE_KINDS.has(row.kind)) {
              if (index > 0 && FEE_KINDS.has(breakdown.rows[index - 1].kind)) return null;
              return (
                <Fragment key="fees">
                  {breakdown.feeGroups.map((group) => (
                    <FeeGroupLine
                      key={group.kind}
                      group={group}
                      currency={currency}
                      digits={digits}
                      terms={group.kind === 'platformFee' ? feeTerms : null}
                    />
                  ))}
                </Fragment>
              );
            }
            /*
              A lookup rather than a nested ternary: the thing deciding what a customer is shown
              should stay readable, because unreadable is how the wrong label ends up on the
              wrong number.
            */
            const LABELS: Record<string, () => string> = {
              discount: () => t('lineDiscount'),
              // A statutory charge, and its own row only when it is ADDED — an included one is
              // disclosed with the tickets instead, because it is already in the price.
              maintenance: () => t('maintenanceCharge'),
              // Only when the fees cannot be divided exactly; still the buyer's convenience fees.
              fees: () => t('convenienceFees'),
            };
            const label =
              LABELS[row.kind]?.() ?? `${row.label} (${ratePercent(row.rateBasisPoints ?? 0)}%)`;
            return <Line key={key} row label={label} value={value} />;
          })}
        </div>
      ) : null}

      <div
        className={`flex items-center justify-between ${quote ? `mt-2 border-t ${s.rule} pt-2` : ''}`}
      >
        <span className={s.totalLabel}>{totalLabel ?? t('total')}</span>
        {/* Addressable on its own: the amount the buyer is agreeing to is the one thing
            worth being able to point at exactly, from a test or from anywhere else. */}
        <span data-testid="price-total" className={s.total}>
          {quote
            ? money(quote.totalMinor, currency, undefined, digits)
            : fallbackTotalMinor === null
              ? '-'
              : money(fallbackTotalMinor ?? 0, currency, undefined, digits)}
        </span>
      </div>
      {quote && note === null ? null : (
        <p className={`mt-1 ${s.small} ${s.muted}`}>
          {/*
            Three different states, three different sentences. The old copy said the same
            apologetic thing in all of them, which meant it was wrong in the one case that
            matters — when we DO know the full amount and could simply say so.
          */}
          {quote
            ? (note ?? t('priceIsFinal'))
            : loading
              ? t('priceWorking')
              : (emptyNote ?? t('priceAddOne'))}
        </p>
      )}
      {/*
        Said before paying, not discovered on the refund: a buyer who cancels gets the ticket
        price back and the fees stay (refunds.service, long-standing policy); an organizer
        cancellation returns everything. Shown only when there are fees to keep.
      */}
      {breakdown && breakdown.feeGroups.some((g) => g.totalMinor > 0) ? (
        <p data-testid="fees-not-refunded" className={`mt-1 ${s.small} ${s.muted}`}>
          {t('feesNotRefunded')}
        </p>
      ) : null}
    </div>
  );
}

import { cookies } from 'next/headers';
import { marketFor } from '@eticketsgo/shared-types';
import { api as wk } from '@eticketsgo/web-kit/server';
import type { PublicFeeSchedule } from '@eticketsgo/web-kit';
import { Link } from '@/i18n/navigation';
import { localizedMetadata } from '@/lib/seo';
import { serverCitySeed } from '@/lib/city-seed';
import {
  Container,
  Section,
  SectionHeading,
  CtaBand,
  MK_LINK,
  MK_PANEL,
} from '@/components/marketing/kit';
import { PageHero } from '@/components/marketing/blocks';
import { BrandPage } from '@/components/storefront-brand';
import { FeesExplorer } from './fees-explorer';

export const generateMetadata = localizedMetadata('/pricing', {
  title: 'Pricing & Fees',
  description:
    'Ticket fees on ETicketsGo in India (INR) and the United States (USD): no platform fee on free events, the current platform fee bands, payment processing, taxes, and who pays them.',
});

/** Written only when the reader picked a city (web-kit `rememberSelectedMarket`). */
const SELECTED_MARKET_COOKIE = 'etg_selected_market';

/**
 * Which market to show first: the URL, then a city the reader chose, then where the storefront
 * placed them (cookie or first-visit guess), then the first published market. Informational
 * only - checkout prices in the EVENT's market, never this one.
 */
async function initialMarket(
  explicit: string | undefined,
  codes: string[],
): Promise<{ code: string; explicit: boolean }> {
  const pick = (v: string | null | undefined) => {
    const code = v ? marketFor(decodeURIComponent(v))?.code : undefined;
    return code && codes.includes(code) ? code : null;
  };
  const fromUrl = pick(explicit);
  if (fromUrl) return { code: fromUrl, explicit: true };
  let chosen: string | null = null;
  try {
    chosen = pick((await cookies()).get(SELECTED_MARKET_COOKIE)?.value);
  } catch {
    /* no cookie store here */
  }
  if (chosen) return { code: chosen, explicit: false };
  const seeded = pick((await serverCitySeed()).country);
  return { code: seeded ?? codes[0] ?? 'IN', explicit: false };
}

async function loadSchedules(): Promise<PublicFeeSchedule[] | null> {
  try {
    return await wk.request<PublicFeeSchedule[]>('/public/fees', { auth: false });
  } catch {
    return null;
  }
}

const CHARGES: { title: string; body: string }[] = [
  {
    title: 'Platform fee',
    body: "What ETicketsGo charges for selling and delivering a ticket. It follows the published bands above, for the event's country and currency, and is never charged on a free event.",
  },
  {
    title: 'Payment processing',
    body: 'Covers taking the payment by card, UPI or wallet. It is its own line at checkout and is not part of the platform fee. A platform fee waiver does not remove it.',
  },
  {
    title: 'Taxes',
    body: "Added where the law requires, based on the event's location and the type of ticket, and shown as separate lines at checkout. In India, GST can apply to the ticket and to the fees.",
  },
  {
    title: 'Organizer plans',
    body: 'Selling tickets needs no paid plan. The optional Pro and Premium plans add marketing tools; organizers see their prices in the organizer console before subscribing. A plan is paid by the organizer and is never added to a ticket.',
  },
];

const WHO_PAYS: { title: string; body: string }[] = [
  {
    title: 'The attendee pays',
    body: 'The fees are added on top of the ticket price. The buyer sees each one, by name, before paying.',
  },
  {
    title: 'The organizer absorbs them',
    body: "The buyer pays the ticket price only. The fees come out of the organizer's payout instead.",
  },
  {
    title: 'Split',
    body: "The fees are shared 50/50 between the buyer and the organizer. Checkout shows the buyer's half.",
  },
  {
    title: 'Reduced or waived',
    body: 'By agreement, ETicketsGo can lower or waive the platform fee for an organizer or an event. A reduction only ever lowers the fee, and checkout shows the amount that applies.',
  },
];

export default async function PricingPage({
  searchParams,
}: {
  searchParams: Promise<{ country?: string | string[] }>;
}) {
  const sp = await searchParams;
  const asked = Array.isArray(sp.country) ? sp.country[0] : sp.country;
  const schedules = await loadSchedules();
  const start = await initialMarket(
    asked,
    (schedules ?? []).map((s) => s.country),
  );

  return (
    <BrandPage>
      <PageHero
        eyebrow="Pricing & Fees"
        title="What a ticket costs, before you pay"
        lead="Free events are free. On paid tickets, every fee is shown by name before payment. These are the fees we charge today in India and the United States."
      />

      <Section>
        <Container className="max-w-5xl">
          {schedules ? (
            <FeesExplorer
              schedules={schedules}
              initialCountry={start.code}
              explicit={start.explicit}
            />
          ) : (
            <div className={`${MK_PANEL} p-6 text-brand-ui text-brand-ink-2`} role="status">
              The current fee schedule could not be loaded. Every fee on an order is shown in full
              at checkout before you pay.
            </div>
          )}
        </Container>
      </Section>

      <Section className="border-t border-brand-line bg-brand-sunken">
        <Container className="max-w-5xl">
          <SectionHeading eyebrow="On your receipt" title="What each charge is" />
          <div className="mt-10 grid gap-5 grid-cols-1 sm:grid-cols-2">
            {CHARGES.map((c) => (
              <div key={c.title} className={`${MK_PANEL} p-6`}>
                <h3 className="font-brand-display text-brand-d3 text-brand-ink">{c.title}</h3>
                <p className="mt-2 text-brand-ui leading-relaxed text-brand-ink-2">{c.body}</p>
              </div>
            ))}
          </div>
        </Container>
      </Section>

      <Section className="border-t border-brand-line">
        <Container className="max-w-5xl">
          <SectionHeading
            eyebrow="For organizers"
            title="Who pays the fees"
            lead="The organizer decides for each event."
          />
          <div className="mt-10 grid gap-5 grid-cols-1 sm:grid-cols-2">
            {WHO_PAYS.map((c) => (
              <div key={c.title} className={`${MK_PANEL} p-6`}>
                <h3 className="font-brand-display text-brand-d3 text-brand-ink">{c.title}</h3>
                <p className="mt-2 text-brand-ui leading-relaxed text-brand-ink-2">{c.body}</p>
              </div>
            ))}
          </div>
        </Container>
      </Section>

      <Section className="border-t border-brand-line">
        <Container className="max-w-3xl">
          <SectionHeading eyebrow="Questions" title="Fee questions" />
          <div className="mt-10 divide-y divide-brand-line rounded-brand-card border border-brand-line bg-brand-surface">
            {[
              [
                'Are free events really free?',
                'Yes. An order with nothing to pay has no platform fee and no payment processing fee. In an order that mixes free and paid tickets, the per-ticket part of the fee counts paid tickets only.',
              ],
              [
                'Is the fee worked out per ticket or per order?',
                'Per ticket. Each paid ticket falls in the band for its own price, after its share of any discount, so an order with tickets at different prices can use more than one band. A percentage is taken only of the tickets in its band. The calculator above shows how a given order is charged.',
              ],
              [
                "Which country's fees apply to me?",
                "The event's. An event in India is priced in rupees under the India fees, and an event in the United States in dollars under the US fees, wherever you are browsing from.",
              ],
              [
                'Can the fee at checkout differ from the calculator?',
                'Yes, and checkout is always the amount you pay. Taxes, a state or regional fee band, a regulated cap on cinema booking fees, or a fee the organizer absorbs or has had reduced are applied there.',
              ],
              [
                'Do I get the fees back with a refund?',
                'If you ask for a refund, you get back the ticket price and the tax on it; the fees are not refunded. If the event is cancelled, you get back everything you paid, fees included. The refund policy has the details.',
              ],
            ].map(([q, a]) => (
              <details
                key={q}
                className="group px-5 py-4 [&_summary::-webkit-details-marker]:hidden"
              >
                <summary className="flex cursor-pointer items-center justify-between gap-4 text-brand-ui font-semibold text-brand-ink">
                  {q}
                  <span
                    className="text-brand-ink-3 transition-transform group-open:rotate-45"
                    aria-hidden
                  >
                    +
                  </span>
                </summary>
                <p className="mt-3 text-brand-ui leading-relaxed text-brand-ink-2">{a}</p>
              </details>
            ))}
          </div>
          <p className="mt-6 text-brand-ui text-brand-ink-2">
            Read the{' '}
            <Link className={MK_LINK} href="/refunds">
              refund policy
            </Link>
            , the{' '}
            <Link className={MK_LINK} href="/terms">
              terms
            </Link>{' '}
            and the{' '}
            <Link className={MK_LINK} href="/faq">
              FAQ
            </Link>
            .
          </p>
        </Container>
      </Section>

      <Section className="border-t border-brand-line">
        <CtaBand
          title="Sell your first event"
          lead="Create an account and set up an event. You only pay fees when you sell paid tickets."
          primaryHref="/register?intent=organizer"
          primaryLabel="Get started"
          secondaryHref="/contact"
          secondaryLabel="Talk to us"
        />
      </Section>
    </BrandPage>
  );
}

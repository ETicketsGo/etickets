# India GST in production: findings, 2026-12-05

This is a read-only investigation. Nothing in production was changed and no historical
record was touched. This is not tax advice: an accountant answers the open questions in
`docs/INDIA_GST_BUSINESS_DECISIONS.md` before anything is switched on.

## 1. Why production charges no GST

It is the designed default, not a defect. **Production has no active GST rule.**

- Tax comes only from `TaxRule` rows with `active: true` in the sale's currency
  (`apps/api/src/tax/providers/manual-tax.provider.ts`). With none, a quote has no tax lines.
- `TAX_PROVIDER` is unset in production, so the provider is `manual`
  (`apps/api/src/tax/tax.module.ts`).
- The India seed writes its rules switched OFF. Only `--activate` (or
  `SEED_OPERATION=india-gst-activate` on db-seed) switches them on
  (`apps/api/prisma/seed-india-gst.ts`). Nobody has done that, by design.
- No feature flag is involved. The organizer GST fields change only the receipt's title,
  never the amount.

**Seen in production (anonymous, read-only quote).**

- The only live INR event is "Crochet Social", Telangana, category Workshop.
- Quote for a Rs 249 ticket: `taxLines: []`, `taxMinor: 0`, total Rs 253.98 (payment fee
  Rs 4.98; booking fee waived by a policy).
- With any admission rule active, this event has no GST classification, so it would have
  been refused. The quote therefore also proves that no admission rule is active.

**Not confirmed** (needs database or variable access):

- whether the rule rows exist but are off, or were never written;
- the value of `PLATFORM_TAX_REGION`.

## 2. GST on ticket prices (admission)

- **Rates as shipped** (`apps/api/prisma/india-gst-rules.ts`), effective 22 Sep 2025, included in
  the ticket price:

  | Category                            | Rate                       |
  | ----------------------------------- | -------------------------- |
  | Cinema                              | 5% up to Rs 100, 18% above |
  | Recognised sports, live performance | 0% up to Rs 500, 18% above |
  | Amusement, other entertainment      | 18%                        |

  Each band applies per ticket, not per order. A discount is spread across the tickets before
  the tax is worked out.

- **Included, not added.** The tax is taken out of the ticket price, so the buyer pays the
  same ticket price.
- **No catch-all since 88220eeb (2026-10-14).** A paid ticket is refused with 409 when:
  - its event has no tax category, or
  - its category has no rule (40% categories, conference).

  Free tickets are never rated.

- **Supplier.** The organizer is treated as the supplier. Place of supply compares the
  venue's state with the organizer's registered state.
- **Unregistered organizers.** GST is still collected, and the receipt says "not a tax
  invoice". The admin screen counts these organizers but blocks nothing.

## 3. GST on the platform fee (booking + payment fee)

- One fee rule at **18%, added on top** of the customer's fee.
- **Place of supply:** the buyer's state against `PLATFORM_TAX_REGION`.
- **The platform has no GSTIN recorded:**
  - `LEGAL_ENTITIES.IN.taxId` is null in `packages/shared-types/src/legal.ts`;
  - there is no `BILLING_SELLER_GSTIN_IN` in production.
- **Price change.** Switching the fee rule on raises every Indian order by 18% of the
  customer's fee:
  - Rs 500 ticket: 525.30 becomes 529.86;
  - the live Rs 249 order: 253.98 becomes 254.88.

## 4. Payment processing fee

- A flat 2% of tickets plus booking fee (`DEFAULT_PAYMENT_FEE_BPS = 200`). It is not
  Razorpay's actual cost.
- With "customer pays", it is part of the customer's fee. Once the fee rule is on, it is
  taxed at 18% too (business decisions, Q2).
- Nothing records Razorpay's own fee or the GST Razorpay charges on it. A production audit on
  2026-11-29 saw a Razorpay fee of 0 on UPI while buyers paid a payment fee. The platform
  keeps the difference: a business and disclosure question, not a tax-engine one.

## 5. Settings that interact

| Setting                       | Effect                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| Fee bands                     | Chosen by each ticket's own price; flat fees are per ticket by default                 |
| Fee policies (waive/override) | Per event or per organizer. One is live on the production event above                  |
| Fee mode "organizer pays"     | No customer fee, so no fee GST, and the platform's fee to the organizer is never taxed |
| Organizer tax fields          | Receipt title only                                                                     |

## 6. Recommended corrections

| #   | Kind                                     | Correction                                                                                                                                                                                                                                                                                                                             |
| --- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | BUSINESS DECISION (accountant)           | Answer the open questions in the business-decisions doc:<br>• Q1: is fee GST added or included?<br>• Q2: is the payment fee the platform's own service?<br>• Q4: the rate table.<br>• Q10: who pays the admission GST to the government, the platform or the organizer?<br>• Q11: TCS (tax collected at source).<br>• Q12: start date. |
| 2   | CONFIG (production data, owner approval) | Register the platform GSTIN and state, then set `PLATFORM_TAX_REGION`. Fill `LEGAL_ENTITIES.IN.taxId`; that one is a small code change                                                                                                                                                                                                 |
| 3   | CONFIG (organizers)                      | Give every live paid INR event a GST category **before** any admission rule is switched on, or its sales are refused                                                                                                                                                                                                                   |
| 4   | CODE                                     | Payouts pay organizers the full face value and hold back no GST (`settlement.service.ts`). If the answer to Q10 is "the platform", payouts must change first                                                                                                                                                                           |
| 5   | CODE (latent)                            | `calculateFees` called with `taxRules` charges included tax twice and throws on banded rules. No production caller does this; remove the parameter or guard it                                                                                                                                                                         |
| 6   | DOC                                      | Q5 in the business-decisions doc described an 18% catch-all. Corrected in this PR: such sales are refused                                                                                                                                                                                                                              |

**Do not switch on fee GST before there is a platform GSTIN.** It would collect GST the
platform cannot invoice under its own registration.

## 7. Safe way to switch it on (later, with approval)

1. **Back up** with `predeploy-backup.sh`.
2. **Write the rules, still switched off:** `SEED_OPERATION=india-gst` on db-seed. It never
   overwrites an existing rule and changes no price.
3. **Review:** the admin tax-rules page, and `GET /admin/tax-rules/readiness` for unregistered
   organizers.
4. **Classify** every live paid event.
5. **Test quote:** take one and compare it with the worked examples in `INDIA-GST.md`.
6. **Switch on:** per rule in admin, or `SEED_OPERATION=india-gst-activate`. Then clear
   `SEED_OPERATION`.
7. **Tell buyers.** The fee rule raises order totals.

**Past orders are not rewritten.**

- A booking copies its tax lines when it is created.
- A receipt is built once and never changed.
- No code updates either.

The one exception: a coupon applied to a booking that is still awaiting payment re-prices it
at the rules active at that moment.

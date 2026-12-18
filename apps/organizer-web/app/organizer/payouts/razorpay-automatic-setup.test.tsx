import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RazorpayLinkedAccountView } from '@eticketsgo/web-kit';
import { RazorpayAutomaticSetup } from './razorpay-automatic-setup';

const base: RazorpayLinkedAccountView = {
  organizationId: 'org1',
  available: true,
  setup: {
    state: 'NOT_STARTED',
    summary: 'Not set up',
    nextAction: 'Fill in the short form on the Payouts page to get paid automatically.',
  },
  source: null,
  hasAccount: false,
  automaticPayouts: false,
  missing: [],
  prefill: {
    legalName: 'Asha Rao',
    legalForm: 'Individual',
    address: '12 Road No 3, Hyderabad, Telangana, 500034',
    email: 'asha@example.test',
    phoneLast4: '3210',
    bank: 'HDFC Bank ending 6789',
    category: 'media_and_entertainment',
    subcategory: 'ticketing',
    stakeholderName: 'Asha Rao',
    stakeholderEmail: 'asha@example.test',
  },
  needs: { businessPan: false, stakeholderPanRequired: true, stakeholderPanOptional: false },
  categories: [
    { category: 'media_and_entertainment', subcategory: 'ticketing', label: 'Event ticketing' },
  ],
  canSubmit: true,
};

function render(view: RazorpayLinkedAccountView, isOwner = true) {
  const qc = new QueryClient();
  qc.setQueryData(['org-razorpay-linked-account', 'org1'], view);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RazorpayAutomaticSetup orgId="org1" isOwner={isOwner} />
    </QueryClientProvider>,
  );
}

describe('RazorpayAutomaticSetup', () => {
  it('shows what will be sent and asks only for the extra fields; never an account id field', () => {
    const html = render(base);
    expect(html).toContain('HDFC Bank ending 6789');
    expect(html).toContain('phone ending 3210');
    expect(html).toContain('Owner PAN');
    expect(html).not.toContain('Business PAN');
    expect(html).toContain('Set up automatic payouts');
    expect(html).not.toMatch(/acc_|Linked Account ID/i);
  });

  it('lists what is missing with a link to fix it, and shows no form', () => {
    const html = render({
      ...base,
      canSubmit: false,
      missing: [
        {
          key: 'bank',
          message: 'Your bank account must be verified first. We will tell you when it is.',
          fixPath: '/organizer/payouts#bank-account',
        },
      ],
    });
    expect(html).toContain('Your bank account must be verified first.');
    expect(html).not.toContain('razorpay-linked-account-form');
  });

  it("shows Razorpay's correction in plain words and offers to send again", () => {
    const html = render({
      ...base,
      hasAccount: true,
      source: 'API',
      setup: {
        state: 'ACTION_REQUIRED',
        summary: 'Razorpay needs a correction',
        nextAction:
          "Razorpay asked us to correct your business's PAN. Check it and send the form again.",
      },
    });
    expect(html).toContain('Action needed');
    expect(html).toContain('Razorpay asked us to correct your business&#x27;s PAN.');
    expect(html).toContain('Send again');
  });

  it('a manager sees the status but is told an owner sets it up', () => {
    const html = render(base, false);
    expect(html).not.toContain('razorpay-linked-account-form');
    expect(html).toContain('An owner of this organization can set this up.');
  });

  it('verified: no form', () => {
    const html = render({
      ...base,
      hasAccount: true,
      automaticPayouts: true,
      canSubmit: false,
      setup: { state: 'VERIFIED', summary: 'Verified by Razorpay', nextAction: null },
    });
    expect(html).toContain('Verified by Razorpay');
    expect(html).toContain('paid automatically after each event');
    expect(html).not.toContain('razorpay-linked-account-form');
  });
});

import { describe, expect, it } from 'vitest';
import {
  organizerApplication,
  organizerStage,
  entityKind,
  type OrganizerApplicationInput,
} from './organizer-application';

const NO_PAYOUT = { state: 'NOT_STARTED' as const, fixPath: '/organizer/payouts' };

function india(over: Partial<OrganizerApplicationInput> = {}): OrganizerApplicationInput {
  return {
    status: 'PENDING',
    legalName: 'Asha Rao',
    legalEntityType: 'Individual',
    registeredCountry: 'India',
    registeredAddressLine1: '12 MG Road',
    registeredCity: 'Hyderabad',
    registeredRegion: 'Telangana',
    registeredPostalCode: '500001',
    contactEmail: 'hello@asha.test',
    grievanceOfficerName: 'Asha Rao',
    grievanceOfficerEmail: 'asha@asha.test',
    hasPaidEvents: false,
    payout: NO_PAYOUT,
    ...over,
  };
}

function us(over: Partial<OrganizerApplicationInput> = {}): OrganizerApplicationInput {
  return india({
    legalName: 'Meridian Live LLC',
    legalEntityType: 'LLC',
    registeredCountry: 'US',
    registeredCity: 'Meridian',
    registeredRegion: 'Idaho',
    registeredPostalCode: '83642',
    grievanceOfficerName: null,
    grievanceOfficerEmail: null,
    ...over,
  });
}

describe('organizer application', () => {
  it('a complete Indian individual is ready to submit, without a tax number or bank account', () => {
    const app = organizerApplication(india());
    expect(app.stage).toBe('READY_TO_SUBMIT');
    expect(app.missingForApproval).toEqual([]);
    expect(app.canSubmit).toBe(true);
    expect(app.items.find((i) => i.key === 'payout-setup')?.state).toBe('NOT_NEEDED');
  });

  it('India requires a complaints officer; the US only recommends one', () => {
    const inApp = organizerApplication(india({ grievanceOfficerName: null }));
    expect(inApp.stage).toBe('SETUP_INCOMPLETE');
    expect(inApp.missingForApproval).toEqual(['grievance-officer']);
    expect(inApp.canSubmit).toBe(false);

    const usApp = organizerApplication(us());
    expect(usApp.items.find((i) => i.key === 'grievance-officer')?.requirement).toBe('RECOMMENDED');
    expect(usApp.canSubmit).toBe(true);
  });

  it('asks for the state and postal code where the market has them', () => {
    const app = organizerApplication(india({ registeredPostalCode: '' }));
    expect(app.missingForApproval).toEqual(['registered-address']);
    expect(app.items.find((i) => i.key === 'registered-address')?.instruction).toContain(
      'PIN code',
    );
  });

  it('a blank legal identity blocks submission', () => {
    const app = organizerApplication(india({ legalEntityType: null }));
    expect(app.missingForApproval).toContain('legal-identity');
    expect(app.canSubmit).toBe(false);
  });

  it('words the identity instruction by legal form, without asking for a document', () => {
    expect(entityKind('Individual')).toBe('PERSON');
    expect(entityKind('Sole proprietorship')).toBe('PERSON');
    expect(entityKind('Society')).toBe('COMMUNITY');
    expect(entityKind('Non-profit')).toBe('COMMUNITY');
    expect(entityKind('LLC')).toBe('BUSINESS');
    const society = organizerApplication(india({ legalEntityType: 'Society' }));
    expect(society.items[0].instruction).toContain('registration certificate');
    for (const item of society.items) expect(item.instruction).not.toMatch(/upload/i);
  });

  it('payout setup is required only for paid tickets, and never for approval', () => {
    const paid = organizerApplication(india({ hasPaidEvents: true }));
    const payout = paid.items.find((i) => i.key === 'payout-setup')!;
    expect(payout.requirement).toBe('PAID_SALES');
    expect(payout.state).toBe('MISSING');
    // Still submittable: payout gates paid sales, not approval.
    expect(paid.canSubmit).toBe(true);
    expect(paid.progress.total).toBe(5);

    const free = organizerApplication(india());
    expect(free.progress.total).toBe(4);
  });

  it('reads the payout status it is given, including a rejection note', () => {
    const app = organizerApplication(
      india({
        hasPaidEvents: true,
        payout: { state: 'NEEDS_CORRECTION', note: 'Name does not match', fixPath: '/x' },
      }),
    );
    const payout = app.items.find((i) => i.key === 'payout-setup')!;
    expect(payout.state).toBe('NEEDS_CORRECTION');
    expect(payout.note).toBe('Name does not match');
    expect(payout.fixPath).toBe('/x');
  });

  it('shows the automatic payout account step beside a verified bank, without changing the item state', () => {
    const app = organizerApplication(
      india({
        hasPaidEvents: true,
        payout: {
          state: 'VERIFIED',
          summary: 'HDFC Bank ending 6789, verified',
          fixPath: '/organizer/payouts#bank-account',
          automaticSetup: {
            provider: 'razorpay',
            state: 'ACTION_REQUIRED',
            summary: 'Razorpay needs a correction',
            nextAction:
              "Razorpay asked us to correct your business's PAN. Check it and send the form again.",
          },
        },
      }),
    );
    const payout = app.items.find((i) => i.key === 'payout-setup')!;
    expect(payout.state).toBe('DONE');
    expect(payout.instruction).toBe(
      "Your bank account is verified. Automatic payouts: Razorpay needs a correction. Razorpay asked us to correct your business's PAN. Check it and send the form again.",
    );
  });

  it('a submitted application is under review and cannot be submitted twice', () => {
    const app = organizerApplication(india({ submittedForReviewAt: new Date() }));
    expect(app.stage).toBe('UNDER_REVIEW');
    expect(app.canSubmit).toBe(false);
  });

  it('corrections mark the named items and allow a resubmission', () => {
    const app = organizerApplication(
      india({
        correctionsRequestedAt: new Date(),
        reviewCorrections: [{ key: 'registered-address', note: 'Add your flat number' }],
      }),
    );
    expect(app.stage).toBe('ACTION_REQUIRED');
    const address = app.items.find((i) => i.key === 'registered-address')!;
    expect(address.state).toBe('NEEDS_CORRECTION');
    expect(address.note).toBe('Add your flat number');
    expect(app.canSubmit).toBe(true);
  });

  it('a correction on a blank item still blocks submission', () => {
    const app = organizerApplication(
      india({
        contactEmail: null,
        correctionsRequestedAt: new Date(),
        reviewCorrections: [{ key: 'support-contact', note: 'Add one' }],
      }),
    );
    expect(app.missingForApproval).toEqual(['support-contact']);
    expect(app.canSubmit).toBe(false);
  });

  it('an approved organizer stays approved however much is missing', () => {
    const app = organizerApplication(
      india({ status: 'APPROVED', registeredAddressLine1: null, grievanceOfficerName: null }),
    );
    expect(app.stage).toBe('APPROVED');
    expect(app.canSubmit).toBe(false);
    expect(app.missingForApproval).toEqual(['registered-address', 'grievance-officer']);
  });

  it('never says pending approval for an organizer who has not submitted', () => {
    expect(organizerStage({ status: 'PENDING' }, false)).toBe('SETUP_INCOMPLETE');
    expect(organizerStage({ status: 'PENDING' }, true)).toBe('READY_TO_SUBMIT');
    expect(organizerStage({ status: 'REJECTED' }, true)).toBe('REJECTED');
  });
});

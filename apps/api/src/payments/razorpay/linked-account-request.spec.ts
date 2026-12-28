import { redactValues } from './razorpay-linked-account.service';
import {
  buildLinkedAccountRequests,
  formNeeds,
  LinkedAccountInputError,
  missingSavedFacts,
  onboardingFromActivation,
  razorpayBusinessType,
  razorpayPhone,
  razorpayState,
  requirementWords,
  routeSetupFromAccount,
  routeSetupState,
  savedTaxIds,
  storedRequirements,
  type OrganizationFacts,
} from './linked-account-request';

const org = (over: Partial<OrganizationFacts> = {}): OrganizationFacts => ({
  id: 'cmorg0000000000000000000001',
  name: 'Stitch and Spills',
  status: 'APPROVED',
  legalName: 'Stitch and Spills LLP',
  legalEntityType: 'LLP',
  taxRegistrationKind: 'GSTIN',
  taxRegistrationNumber: '36AAJFS1234K1Z5',
  registeredAddressLine1: '12 Road No 3',
  registeredAddressLine2: 'Banjara Hills',
  registeredCity: 'Hyderabad',
  registeredRegion: 'Telangana',
  registeredPostalCode: '500034',
  registeredCountry: 'IN',
  contactEmail: 'hello@stitch.test',
  contactPhone: '+91 98765 43210',
  financeContactName: 'Asha Rao',
  financeContactEmail: 'money@stitch.test',
  financeContactPhone: null,
  ...over,
});
const bank = {
  id: 'bank1',
  version: 3,
  holderName: 'Stitch and Spills LLP',
  bankName: 'HDFC Bank',
  bankCode: 'hdfc0001234',
  accountLast4: '6789',
  verified: true,
  accountNumber: '50100123456789',
};
const form = {
  category: 'media_and_entertainment',
  subcategory: 'ticketing',
  stakeholderName: 'Asha Rao',
  stakeholderEmail: 'asha@stitch.test',
  stakeholderPan: null,
  acceptTerms: true,
};

describe('linked account request: reuse saved details', () => {
  it('maps our India legal forms to Razorpay business types', () => {
    expect(razorpayBusinessType('Sole proprietorship')).toBe('proprietorship');
    expect(razorpayBusinessType('Private limited company')).toBe('private_limited');
    expect(razorpayBusinessType('LLP')).toBe('llp');
    expect(razorpayBusinessType('Individual')).toBe('individual');
    expect(razorpayBusinessType('Hindu undivided family')).toBe('other');
    expect(razorpayBusinessType('Something else')).toBeNull();
  });

  it('reads the business PAN out of a saved GSTIN, so it is never asked again', () => {
    expect(savedTaxIds('GSTIN', '36AAJFS1234K1Z5')).toEqual({
      gst: '36AAJFS1234K1Z5',
      pan: 'AAJFS1234K',
    });
    expect(savedTaxIds('PAN', 'aajfs1234k')).toEqual({ gst: null, pan: 'AAJFS1234K' });
    // A personal PAN saved as the business number is not a business PAN.
    expect(savedTaxIds('PAN', 'ABCPE1234F')).toEqual({ gst: null, pan: null });
    expect(formNeeds(org()).businessPan).toBe(false);
    expect(formNeeds(org({ taxRegistrationKind: 'Not GST registered' })).businessPan).toBe(true);
  });

  it('normalises phone and state the way Razorpay takes them', () => {
    expect(razorpayPhone('+91 98765 43210')).toBe('9876543210');
    expect(razorpayPhone('098765 43210')).toBe('9876543210');
    expect(razorpayPhone('12')).toBeNull();
    expect(razorpayState('TG')).toBe('TELANGANA');
    expect(razorpayState('Telangana')).toBe('TELANGANA');
    expect(razorpayState('Narnia')).toBeNull();
  });

  it('builds the three request bodies from saved details plus the form', () => {
    const r = buildLinkedAccountRequests(org(), bank, form);
    expect(r.account).toMatchObject({
      email: 'money@stitch.test',
      phone: '9876543210',
      type: 'route',
      legal_business_name: 'Stitch and Spills LLP',
      business_type: 'llp',
      profile: {
        category: 'media_and_entertainment',
        subcategory: 'ticketing',
        addresses: {
          registered: {
            street1: '12 Road No 3',
            street2: 'Banjara Hills',
            city: 'Hyderabad',
            state: 'TELANGANA',
            postal_code: '500034',
            country: 'IN',
          },
        },
      },
      legal_info: { pan: 'AAJFS1234K', gst: '36AAJFS1234K1Z5' },
    });
    expect(r.account.reference_id.length).toBeLessThanOrEqual(20);
    expect(r.stakeholder).toEqual({
      name: 'Asha Rao',
      email: 'asha@stitch.test',
      notes: { organizationId: 'cmorg0000000000000000000001' },
    });
    expect(r.settlements).toEqual({
      settlements: {
        account_number: '50100123456789',
        ifsc_code: 'HDFC0001234',
        beneficiary_name: 'Stitch and Spills LLP',
      },
      tnc_accepted: true,
    });
  });

  it("an individual is KYC'd on the owner's personal PAN, with no business PAN sent", () => {
    const individual = org({
      legalEntityType: 'Individual',
      taxRegistrationKind: 'Not GST registered',
      taxRegistrationNumber: null,
    });
    expect(formNeeds(individual)).toMatchObject({
      businessPan: false,
      stakeholderPanRequired: true,
    });
    expect(() => buildLinkedAccountRequests(individual, bank, form)).toThrow(
      expect.objectContaining({ field: 'stakeholderPan' }),
    );
    expect(() =>
      buildLinkedAccountRequests(individual, bank, { ...form, stakeholderPan: 'AAJFS1234K' }),
    ).toThrow(expect.objectContaining({ field: 'stakeholderPan' }));
    const r = buildLinkedAccountRequests(individual, bank, {
      ...form,
      stakeholderPan: 'abcpe1234f',
    });
    expect(r.account).not.toHaveProperty('legal_info');
    expect(r.stakeholder.kyc).toEqual({ pan: 'ABCPE1234F' });
  });

  it('a registered business without a saved PAN must type a business PAN', () => {
    const noTax = org({ taxRegistrationKind: 'Not GST registered', taxRegistrationNumber: null });
    expect(() => buildLinkedAccountRequests(noTax, bank, form)).toThrow(LinkedAccountInputError);
    expect(() =>
      buildLinkedAccountRequests(noTax, bank, { ...form, businessPan: 'ABCPE1234F' }),
    ).toThrow(expect.objectContaining({ field: 'businessPan' }));
    const r = buildLinkedAccountRequests(noTax, bank, { ...form, businessPan: 'AAJFS1234K' });
    expect(r.account.legal_info).toEqual({ pan: 'AAJFS1234K' });
  });

  it('refuses without terms, or with a category we do not offer', () => {
    expect(() => buildLinkedAccountRequests(org(), bank, { ...form, acceptTerms: false })).toThrow(
      expect.objectContaining({ field: 'acceptTerms' }),
    );
    expect(() =>
      buildLinkedAccountRequests(org(), bank, { ...form, subcategory: 'casino' }),
    ).toThrow(expect.objectContaining({ field: 'category' }));
  });

  it('names every missing saved detail with where to fix it, and needs a VERIFIED bank', () => {
    expect(missingSavedFacts(org(), bank)).toEqual([]);
    const gaps = missingSavedFacts(
      org({
        status: 'PENDING',
        registeredPostalCode: '12',
        financeContactPhone: null,
        contactPhone: null,
      }),
      { ...bank, verified: false },
    ).map((m) => m.key);
    expect(gaps).toEqual(['approval', 'address', 'phone', 'bank']);
    expect(missingSavedFacts(org({ registeredCountry: 'US' }), null).map((m) => m.key)).toEqual([
      'country',
      'bank',
    ]);
  });
});

describe('linked account status in plain words', () => {
  it('walks not started -> checking -> correction -> verified', () => {
    const base = { productId: null, activation: null, requirements: [], lastError: null };
    expect(routeSetupState({ ...base, accountId: null }).state).toBe('NOT_STARTED');
    expect(
      routeSetupState({ ...base, accountId: null, lastError: 'Razorpay said: email taken' }),
    ).toMatchObject({ state: 'ACTION_REQUIRED' });
    expect(routeSetupState({ ...base, accountId: 'acc_1' }).state).toBe('ACTION_REQUIRED');
    expect(
      routeSetupState({ ...base, accountId: 'acc_1', productId: 'p', activation: 'under_review' }),
    ).toMatchObject({ state: 'IN_PROGRESS' });
    const fix = routeSetupState({
      ...base,
      accountId: 'acc_1',
      productId: 'p',
      activation: 'needs_clarification',
      requirements: [
        { fieldReference: 'settlements.account_number', reasonCode: 'needs_clarification' },
        { fieldReference: 'legal_info.pan', reasonCode: 'field_missing' },
      ],
    });
    expect(fix.state).toBe('ACTION_REQUIRED');
    expect(fix.nextAction).toBe(
      "Razorpay asked us to correct your bank account details. Check it and send the form again. Razorpay needs your business's PAN.",
    );
    expect(
      routeSetupState({ ...base, accountId: 'acc_1', productId: 'p', activation: 'activated' }),
    ).toEqual({ state: 'VERIFIED', summary: 'Verified by Razorpay', nextAction: null });
  });

  it('a document request sends the organizer to support', () => {
    expect(
      requirementWords({
        fieldReference: 'individual_proof_of_address',
        reasonCode: 'document_missing',
      }),
    ).toBe(
      'Razorpay needs a document for your registered address. Contact ETicketsGo support to send it.',
    );
  });

  it('keeps only field and reason from Razorpay requirements, never values', () => {
    expect(
      storedRequirements([
        {
          field_reference: 'legal_info.pan',
          reason_code: 'field_missing',
          resolution_url: '/accounts/acc_1/...',
          value: 'AAJFS1234K',
        },
        { nonsense: true },
      ]),
    ).toEqual([{ fieldReference: 'legal_info.pan', reasonCode: 'field_missing' }]);
  });

  it('maps activation to the account columns automatic payouts read', () => {
    expect(onboardingFromActivation('activated')).toEqual({
      onboardingStatus: 'ENABLED',
      payoutsEnabled: true,
    });
    expect(onboardingFromActivation('needs_clarification').payoutsEnabled).toBe(false);
    expect(onboardingFromActivation(null).onboardingStatus).toBe('ONBOARDING');
  });

  it('an id connected by hand is read from its onboarding status', () => {
    const connected = {
      providerAccountId: 'acc_1',
      accountSource: 'ADMIN',
      routeProductId: null,
      routeActivationStatus: null,
      routeRequirements: null,
      routeLastError: null,
    };
    expect(routeSetupFromAccount({ ...connected, onboardingStatus: 'ENABLED' }).state).toBe(
      'VERIFIED',
    );
    expect(
      routeSetupFromAccount({ ...connected, onboardingStatus: 'PENDING_VERIFICATION' }).state,
    ).toBe('IN_PROGRESS');
    expect(routeSetupFromAccount(null).state).toBe('NOT_STARTED');
  });
});

describe('redactValues (Razorpay refusal text that is stored and shown)', () => {
  it('masks email addresses, GSTIN, PAN and long numbers', () => {
    expect(
      redactValues(
        'Email asha.rao+fin@la.test exists; GSTIN 29ABCDE1234F1Z5, PAN ABCPE1234F, a/c 123456789',
      ),
    ).toBe('Email [email] exists; GSTIN [GSTIN], PAN [PAN], a/c [number]');
  });
});

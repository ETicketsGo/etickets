import { z } from 'zod';
import { Role, contactEmailProblem, isReservedEmail } from '@eticketsgo/shared-types';
import {
  deliverableEmailSchema,
  emailSchema,
  passwordSchema,
  registrableEmailSchema,
} from './common';

/*
  ── WHY REGISTRATION ASKS WHO YOU ARE ──────────────────────────────────────────────
  It used to ask for a trading name and an optional support address, and nothing else. The
  approval gate then refused every one of them for not having declared a legal identity,
  so an admin's first act on a new organizer was to ask for facts the form never requested.
  That is the platform making its own onboarding fail.

  These stay OPTIONAL at this layer on purpose. The registration FORM asks for them and
  will not submit without them; the API tolerates their absence because a seed, an import
  or a support call that creates a shell to fill in later is legitimate, and approval is
  where the requirement actually bites.
*/
export const createOrganizationSchema = z.object({
  name: z.string().trim().min(2).max(160),
  contactEmail: emailSchema.pipe(deliverableEmailSchema).optional(),
  legalName: z.string().trim().max(200).optional(),
  legalEntityType: z.string().trim().max(80).optional(),
  registeredCountry: z.string().trim().max(80).optional(),
  taxRegistrationKind: z.string().trim().max(40).optional(),
  taxRegistrationNumber: z.string().trim().max(64).optional(),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

// A trimmed, length-capped URL that also accepts '' (used to clear the field).
const optionalUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^https?:\/\/.+/i.test(v), {
    message: 'Enter a valid URL starting with http:// or https://',
  })
  .optional();

/*
  A picture field also accepts the API path an UPLOAD writes (`/public/organizers/<id>/logo?v=…`).
  Without this, the profile form echoed that path back on every save and was refused as "not a
  valid URL", so once an organizer had uploaded a picture no other profile field could be saved.
*/
const ORG_IMAGE_PATH = /^\/public\/organizers\/[A-Za-z0-9_-]+\/(logo|cover)(\?v=[0-9a-f]+)?$/;
const optionalImageUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^https?:\/\/.+/i.test(v) || ORG_IMAGE_PATH.test(v), {
    message: 'Enter a valid URL starting with http:// or https://',
  })
  .optional();

/*
  A contact address on Settings: trimmed, '' clears it, and anything else must be a real
  address. Not zod's `.email()`, which refuses internationalised domains ("info@bücher.de"):
  `contactEmailProblem` is the rule the console checks as the person types, so the two agree.
*/
const contactEmail = z
  .string()
  .trim()
  .max(254)
  .superRefine((v, ctx) => {
    const problem = contactEmailProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  })
  .transform((v) => v.toLowerCase())
  .optional();

// Public organizer profile (v1.2 WS6). Every field is optional; '' clears it.
export const updateOrganizationProfileSchema = z.object({
  description: z.string().trim().max(2000).optional(),
  logoUrl: optionalImageUrl,
  coverImageUrl: optionalImageUrl,
  website: optionalUrl,
  twitterUrl: optionalUrl,
  instagramUrl: optionalUrl,
  facebookUrl: optionalUrl,
  // Shown to the public, so it must also be an address mail can reach (not a reserved domain).
  contactEmail: contactEmail.refine((v) => !v || !isReservedEmail(v), {
    message: 'Add an email address customers can write to.',
  }),
  /*
    E.164 when changed (the console sends it that way); the country rule is applied by the API
    against the stored value, so an older number saved in another shape keeps saving untouched.
  */
  contactPhone: z.string().trim().max(40).optional(),
  /**
   * The accent palette this organization's workspace is rendered in.
   *
   * An enum, not free text, and that is the point: a colour nobody checked is an
   * accessibility regression waiting for one organization to find. Every palette named here
   * has its contrast pairs verified by the design system's own build, in light and dark, so
   * the set of things this field can say is exactly the set of things that are legible.
   *
   * '' clears it back to the platform default, matching every other field on this form.
   */
  consoleTheme: z
    .union([z.enum(['default', 'violet', 'emerald', 'amber', 'rose', 'slate']), z.literal('')])
    .optional(),
});
export type UpdateOrganizationProfileInput = z.infer<typeof updateOrganizationProfileSchema>;

/** Optional trimmed text that also accepts '' to clear the field. */
const clearableText = (max: number) => z.string().trim().max(max).optional();

/**
 * The seller's legal and tax identity — everything an invoice has to name.
 *
 * ── WHAT IS DELIBERATELY NOT VALIDATED HERE ───────────────────────────────────────────
 * The registration NUMBER is checked for length and character set and nothing else. It is
 * tempting to enforce, say, the 15-character GSTIN pattern, and that would be a mistake:
 * this field has to hold a GSTIN, a US EIN, a Canadian GST/HST number and whatever the next
 * market uses, each with its own format, each subject to change by an authority that does
 * not consult this repository. A regex here would reject valid identifiers and would have to
 * be corrected in a release. Format checking belongs to the tax authority; the platform's
 * job is to record faithfully what the organizer tells it and print it on the document.
 *
 * `taxRegistrationKind` is free text for the same reason — it LABELS the number ("GSTIN",
 * "EIN", "GST/HST") so a reader knows what they are looking at, and an enum here would mean
 * shipping code to enter a new market.
 */
export const updateOrganizationLegalIdentitySchema = z.object({
  legalName: clearableText(200),
  /*
    What the organizer registered AS. Free text at this layer even though the forms offer a
    per-country list, for the same reason the rest of this object is: the list lives in
    MARKETS and grows with each market, and an enum here would mean a release to admit a
    legal form that already exists in a country we already sell in.
  */
  legalEntityType: clearableText(80),
  taxRegistrationKind: clearableText(40),
  taxRegistrationNumber: z
    .string()
    .trim()
    .max(64)
    .refine((v) => v === '' || /^[A-Za-z0-9][A-Za-z0-9 \-/]*$/.test(v), {
      message: 'Use letters, digits, spaces, hyphens or slashes only.',
    })
    .optional(),
  registeredAddressLine1: clearableText(200),
  registeredAddressLine2: clearableText(200),
  registeredCity: clearableText(120),
  registeredRegion: clearableText(120),
  registeredPostalCode: clearableText(20),
  registeredCountry: clearableText(120),
  financeContactName: clearableText(160),
  financeContactEmail: contactEmail,
  financeContactPhone: clearableText(40),
  /*
    ── WHO ANSWERS A COMPLAINT ──────────────────────────────────────────────────────
    A named person, not an inbox. A marketplace selling to the public has to be able to say who
    handles a grievance and how to reach them; India requires it explicitly of an e-commerce
    seller, and the substance is expected in every market this platform sells in.

    Optional at this layer like everything else here, because an organizer fills this form in
    over time and a half-saved form must not be refused. The readiness list is what chases it.
  */
  grievanceOfficerName: clearableText(160),
  grievanceOfficerEmail: contactEmail,
  grievanceOfficerPhone: clearableText(40),
  /*
    Registrations beyond the main one: a second state's sales tax ID, a PAN beside a GSTIN.
    Formats and kinds are checked by the API against the organization's country.
  */
  additionalTaxRegistrations: z
    .array(
      z.object({
        kind: z.string().trim().min(1).max(40),
        number: z.string().trim().min(1, 'Enter the number.').max(64),
      }),
    )
    .max(10)
    .optional(),
});
export type UpdateOrganizationLegalIdentityInput = z.infer<
  typeof updateOrganizationLegalIdentitySchema
>;

export const inviteMemberSchema = z.object({
  email: registrableEmailSchema,
  role: z.enum([Role.ORGANIZER_MANAGER, Role.CHECKIN_STAFF, Role.ORGANIZER_OWNER]),
});
export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;

/** Changing a team member's role: the same roles an invitation can grant. */
export const changeMemberRoleSchema = z.object({
  role: z.enum([Role.ORGANIZER_MANAGER, Role.CHECKIN_STAFF, Role.ORGANIZER_OWNER]),
});
export type ChangeMemberRoleInput = z.infer<typeof changeMemberRoleSchema>;

/**
 * Claiming the account a team invitation CREATED: the code sent to the invited address (which
 * proves the mailbox), the person's name, and the password they choose.
 *
 * Accepting the invitation itself takes no body at all: it needs the invited account's own
 * session and a proved email, never anything the link holder could type (owner decision,
 * 2026-10-26).
 */
export const claimInvitedAccountSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'The code is six digits.'),
  fullName: z.string().trim().min(1).max(120),
  password: passwordSchema,
});
export type ClaimInvitedAccountInput = z.infer<typeof claimInvitedAccountSchema>;

export const reviewDecisionSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  note: z.string().trim().max(1000).optional(),
  /*
    Approve despite a missing legal identity, deliberately and on the record.

    An absolute requirement with no way past it strands the honest case the platform has not
    thought of yet — a market whose registration type nobody has encoded, an organizer whose
    paperwork is genuinely in a different form. So the gate holds by default and a reviewer
    can step over it by saying so, which is audited with the reason.

    Requiring the reason is the point. An override with an optional justification is a
    checkbox somebody ticks; one that will not proceed without a sentence is a decision.
  */
  overrideIdentityCheck: z.object({ reason: z.string().trim().min(10).max(500) }).optional(),
  /*
    Events only: the revision of the event the reviewer was looking at. The decision is refused
    if the organizer changed the event since, so an approval always means the version on screen.
    Optional so a console that predates it still works; the admin console always sends it.
  */
  revision: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{8,64}$/)
    .optional(),
});
export type ReviewDecisionInput = z.infer<typeof reviewDecisionSchema>;

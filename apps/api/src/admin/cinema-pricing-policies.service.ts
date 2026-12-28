import { HttpStatus, Injectable } from '@nestjs/common';
import { invalidateAdvertisedPrices } from '../pricing/advertised-price-cache';
import type { Prisma } from '@prisma/client';
import { marketFor, regionFor } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import {
  resolvePolicy,
  specificity,
  type PolicyRow,
} from '../pricing/cinema-policy/cinema-pricing-policy.resolver';

/**
 * Managing cinema pricing policies from the back office.
 *
 * ── THE RULE THAT SHAPES EVERY METHOD HERE ─────────────────────────────────────────
 * An ACTIVE policy that real bookings were priced under is never edited. It is SUPERSEDED
 * by a new version, and the old row stays exactly as it was.
 *
 * Editing one in place would rewrite the financial interpretation of every order already
 * sold under it — including invoices in customers' hands. Bookings do carry their own
 * snapshot, so the damage would be limited to reports and audits rather than to totals, but
 * "the audit trail now disagrees with the invoice" is not a smaller problem, it is a worse
 * kind of one.
 *
 * DRAFT rows are freely editable, because nothing has ever been priced by them.
 */
export interface PolicyInput {
  country: string;
  region: string;
  district: string;
  city: string;
  currency: string;
  localBodyType?: PolicyRow['localBodyType'];
  cinemaFormat?: PolicyRow['cinemaFormat'];
  climateType?: PolicyRow['climateType'];
  seatCategory?: string | null;
  maintenanceChargeMinor: number;
  maintenanceTreatment: PolicyRow['maintenanceTreatment'];
  maintenanceTaxCategory?: string | null;
  onlineFeePolicy: PolicyRow['onlineFeePolicy'];
  onlineFeeCapMinor?: number | null;
  ticketPriceMinMinor?: number | null;
  ticketPriceMaxMinor?: number | null;
  ticketPriceRule?: string | null;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  regulatoryReference: string;
  regulatoryDocumentUrl?: string | null;
  notes?: string | null;
}

/**
 * The fields an admin may set on a policy by create or edit. Everything else - status,
 * version, activation stamps, supersession links - moves only through activate/supersede,
 * where the checks live. The PATCH body was written to the row as-is, so `{ status: 'ACTIVE' }`
 * activated a policy without a single activation check (including the production block on an
 * order nobody has read).
 */
const EDITABLE_POLICY_FIELDS = [
  'country',
  'region',
  'district',
  'city',
  'currency',
  'localBodyType',
  'cinemaFormat',
  'climateType',
  'seatCategory',
  'maintenanceChargeMinor',
  'maintenanceTreatment',
  'maintenanceTaxCategory',
  'onlineFeePolicy',
  'onlineFeeCapMinor',
  'ticketPriceMinMinor',
  'ticketPriceMaxMinor',
  'ticketPriceRule',
  'effectiveFrom',
  'effectiveTo',
  'regulatoryReference',
  'regulatoryDocumentUrl',
  'notes',
] as const satisfies readonly (keyof PolicyInput)[];

/** The editable fields of `input`; any other field is refused, never silently written. */
export function editablePolicyFields<T extends object>(input: T): Partial<PolicyInput> {
  const allowed = new Set<string>(EDITABLE_POLICY_FIELDS);
  const refused = Object.keys(input).filter((k) => !allowed.has(k));
  if (refused.length > 0) {
    throw new AppException(
      ErrorCodes.VALIDATION_FAILED,
      `These fields cannot be set here: ${refused.join(', ')}. A policy's status changes only through activate or supersede.`,
      HttpStatus.BAD_REQUEST,
      { reason: 'POLICY_FIELD_NOT_EDITABLE', fields: refused },
    );
  }
  return input as Partial<PolicyInput>;
}

type CinemaPricingPolicyRecord = Prisma.CinemaPricingPolicyGetPayload<object>;

/** The jurisdiction an admin is looking at, and which page of it. Blank means "any". */
export interface PolicyListQuery {
  country?: string | null;
  region?: string | null;
  city?: string | null;
  page?: number;
  pageSize?: number;
}

export interface PolicyListFacets {
  /** Cities to offer for the selected state. Empty until a state is chosen. */
  cities: string[];
  /** Whether any policy, in any status, applies in the selected country at all. */
  countryHasPolicies: boolean;
  /** Which classification questions a policy in this country actually asks. */
  classifications: {
    localBodyType: boolean;
    cinemaFormat: boolean;
    climateType: boolean;
    seatCategories: string[];
  };
}

export interface PolicyListPage {
  data: CinemaPricingPolicyRecord[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
  facets: PolicyListFacets;
}

const WILDCARD = '*';

const clean = (v: string | null | undefined): string | null => v?.trim() || null;

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  Boolean(a?.trim() && b?.trim() && a.trim().toLowerCase() === b.trim().toLowerCase());

/** Case-insensitively distinct, first spelling kept, alphabetical. */
function distinctSorted(values: string[]): string[] {
  const seen = new Map<string, string>();
  for (const v of values) {
    const key = v.trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, v.trim());
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * The policies that apply somewhere in the selected jurisdiction.
 *
 * ── THE SAME TEST THE RESOLVER MAKES ──────────────────────────────────────────────
 * A scope field matches when it is the wildcard or equals the chosen value case-insensitively,
 * which is exactly `scopeMatches` in the resolver. So a nationwide India policy is listed under
 * Telangana (it applies there), an Andhra Pradesh one is not, and a United States filter lists
 * nothing at all when nothing claims the United States. The list used to ignore the filters
 * entirely and showed Andhra Pradesh policies under every country.
 *
 * District is not filtered: the form does not ask for one, so a district-wide policy in the
 * chosen state is shown rather than hidden on a guess about which district a city is in.
 */
export function policyListWhere(q: PolicyListQuery): Prisma.CinemaPricingPolicyWhereInput {
  const and: Prisma.CinemaPricingPolicyWhereInput[] = [];
  const scope = [
    ['country', clean(q.country)],
    ['region', clean(q.region)],
    ['city', clean(q.city)],
  ] as const;
  for (const [field, value] of scope) {
    if (!value) continue;
    and.push({
      OR: [{ [field]: WILDCARD }, { [field]: { equals: value, mode: 'insensitive' } }],
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

@Injectable()
export class CinemaPricingPoliciesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Newest first, all statuses — an admin needs to see history, not only what is live.
   *
   * With no `page` this is every policy in the jurisdiction as an array, which is what the
   * overview summary counts. With a `page` it is one page of them, plus what the filter form
   * needs to offer only valid choices for that jurisdiction.
   */
  async list(q?: PolicyListQuery & { page?: undefined }): Promise<CinemaPricingPolicyRecord[]>;
  async list(q: PolicyListQuery & { page: number }): Promise<PolicyListPage>;
  async list(q?: PolicyListQuery): Promise<CinemaPricingPolicyRecord[] | PolicyListPage>;
  async list(q: PolicyListQuery = {}): Promise<CinemaPricingPolicyRecord[] | PolicyListPage> {
    const where = policyListWhere(q);
    const orderBy: Prisma.CinemaPricingPolicyOrderByWithRelationInput[] = [
      { country: 'asc' },
      { region: 'asc' },
      { effectiveFrom: 'desc' },
      { id: 'asc' },
    ];
    if (q.page == null) return this.prisma.cinemaPricingPolicy.findMany({ where, orderBy });

    const page = Math.max(1, Math.floor(q.page));
    const pageSize = Math.min(100, Math.max(1, Math.floor(q.pageSize ?? 20)));
    const [rows, total, facets] = await Promise.all([
      this.prisma.cinemaPricingPolicy.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.cinemaPricingPolicy.count({ where }),
      this.facets(q),
    ]);
    return {
      data: rows,
      meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
      facets,
    };
  }

  /**
   * What the filter form may offer for the selected jurisdiction, read from data we already
   * hold rather than from a list somebody typed.
   *
   * ── CITIES ────────────────────────────────────────────────────────────────────────
   * There is no master list of cities per state on this platform. The cities that mean
   * something here are the ones a cinema is in and the ones a policy names. Offered only once a
   * state is chosen: a city name alone is not a place, and the old free-text box accepted
   * "Vijayawada" under Telangana and then answered for a place that does not exist.
   *
   * ── CLASSIFICATION ────────────────────────────────────────────────────────────────
   * Local body, format, climate and seat class only change the answer where a policy in the
   * country prices by them. Elsewhere they ask about a regulation that does not exist there,
   * so the form hides them. It is the same test the resolver makes before it asks for a cinema
   * to be classified.
   */
  private async facets(q: PolicyListQuery): Promise<PolicyListFacets> {
    const country = clean(q.country);
    const region = clean(q.region);
    const none: PolicyListFacets = {
      cities: [],
      countryHasPolicies: false,
      classifications: {
        localBodyType: false,
        cinemaFormat: false,
        climateType: false,
        seatCategories: [],
      },
    };
    if (!country) return none;

    const inCountry = await this.prisma.cinemaPricingPolicy.findMany({
      where: policyListWhere({ country }),
      select: {
        region: true,
        city: true,
        localBodyType: true,
        cinemaFormat: true,
        climateType: true,
        seatCategory: true,
      },
    });

    const cities: string[] = [];
    if (region) {
      for (const p of inCountry) {
        if (p.city !== WILDCARD && sameText(p.region, region)) cities.push(p.city);
      }
      cities.push(...(await this.cinemaCities(country, region)));
    }

    return {
      cities: distinctSorted(cities),
      countryHasPolicies: inCountry.length > 0,
      classifications: {
        localBodyType: inCountry.some((p) => p.localBodyType != null),
        cinemaFormat: inCountry.some((p) => p.cinemaFormat != null),
        climateType: inCountry.some((p) => p.climateType != null),
        seatCategories: distinctSorted(
          inCountry.map((p) => p.seatCategory ?? '').filter((c) => c.trim() !== ''),
        ),
      },
    };
  }

  /**
   * The cities cinemas are in, in one state. Read the way the legal-type screen reads a
   * cinema's place: the venue is the place record and the cinema's own columns only fill a gap
   * in an old row. Compared through the market table, so "IN", "india" and "India" are one
   * country and "AP" is Andhra Pradesh.
   */
  private async cinemaCities(country: string, region: string): Promise<string[]> {
    const market = marketFor(country);
    const wantRegion = regionFor(country, region)?.name ?? region;
    const cinemas = await this.prisma.cinema.findMany({
      select: {
        city: true,
        country: true,
        region: true,
        venue: { select: { city: true, region: true, country: true } },
      },
      // A bound, not a page: there are a few hundred cinemas at most, and a facet that quietly
      // stopped at a page boundary would offer an incomplete list without saying so.
      take: 5000,
    });
    const out: string[] = [];
    for (const c of cinemas) {
      const cCountry = c.venue?.country ?? c.country;
      const cRegion = c.venue?.region ?? c.region;
      const cCity = c.venue?.city ?? c.city;
      if (!cCity?.trim() || !cCountry || !cRegion) continue;
      const countryOk = market
        ? marketFor(cCountry)?.code === market.code
        : sameText(cCountry, country);
      if (!countryOk) continue;
      const placeRegion = regionFor(cCountry, cRegion)?.name ?? cRegion;
      if (sameText(placeRegion, wantRegion)) out.push(cCity.trim());
    }
    return out;
  }

  /** Always DRAFT. A policy that arrives ACTIVE prices orders nobody decided to price. */
  async create(actorUserId: string, input: PolicyInput) {
    const row = await this.prisma.cinemaPricingPolicy.create({
      data: { ...(editablePolicyFields(input) as PolicyInput), status: 'DRAFT', version: 1 },
    });
    await this.audit.record({
      actorUserId,
      action: 'CINEMA_PRICING_POLICY_CREATED',
      entityType: 'CinemaPricingPolicy',
      entityId: row.id,
      metadata: { regulatoryReference: row.regulatoryReference, status: 'DRAFT' },
    });
    return row;
  }

  /** Drafts only. See the note at the top of this file. */
  async updateDraft(actorUserId: string, id: string, patch: Partial<PolicyInput>) {
    const fields = editablePolicyFields(patch);
    const existing = await this.mustFind(id);
    if (existing.status !== 'DRAFT') {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `Only a DRAFT policy can be edited. This one is ${existing.status} — supersede it with a new version instead, so what was already priced under it stays readable.`,
        HttpStatus.CONFLICT,
      );
    }
    const row = await this.prisma.cinemaPricingPolicy.update({ where: { id }, data: fields });
    await this.audit.record({
      actorUserId,
      action: 'CINEMA_PRICING_POLICY_DRAFT_UPDATED',
      entityType: 'CinemaPricingPolicy',
      entityId: id,
      metadata: { fields: Object.keys(patch) },
    });
    return row;
  }

  /**
   * Everything that must be true before a policy may price real money, checked in one place.
   *
   * ── WHY A LIST AND NOT A SEQUENCE OF THROWS ────────────────────────────────────────
   * Activation is the moment a jurisdiction starts being enforced. Refusing one reason at a
   * time turns preparing a launch into a guessing game — fix, retry, discover the next
   * blocker, repeat. Every reason is gathered so an admin sees the whole list at once, and so
   * the same list can be shown BEFORE the button is pressed rather than only after.
   */
  async activationPreflight(id: string): Promise<{
    ok: boolean;
    blockers: { code: string; message: string }[];
    warnings: { code: string; message: string }[];
  }> {
    const p = await this.mustFind(id);
    const blockers: { code: string; message: string }[] = [];
    const warnings: { code: string; message: string }[] = [];

    if (p.status !== 'DRAFT') {
      blockers.push({
        code: 'NOT_DRAFT',
        message: `Only a DRAFT policy can be activated. This one is ${p.status}.`,
      });
    }

    if (!p.regulatoryReference?.trim()) {
      blockers.push({
        code: 'NO_REFERENCE',
        message:
          'No regulatory reference. A policy that prices money must name the order it comes from, or nobody can check it later.',
      });
    }

    /*
      An unresolved treatment is not a pricing instruction. Knowing the amount is not knowing
      what to do with it: ₹5 UNCONFIRMED either sits inside the ticket price or on top of it,
      and the two differ by ₹5 a ticket in the customer's favour or the state's.

      The database refuses this too. Repeated here because a constraint violation reaches the
      admin as a Postgres error naming a constraint — technically a refusal, and useless to
      the person who has to act on it.
    */
    if (p.maintenanceTreatment === 'UNCONFIRMED') {
      blockers.push({
        code: 'MAINTENANCE_UNCONFIRMED',
        message: `This policy records a maintenance charge of ${p.maintenanceChargeMinor / 100} but not whether it is included in the ticket price or added to it. Resolve the treatment against ${p.regulatoryReference} before activating.`,
      });
    }
    if (p.maintenanceChargeMinor > 0 && p.maintenanceTreatment === 'NOT_APPLICABLE') {
      blockers.push({
        code: 'MAINTENANCE_CONTRADICTS_ITSELF',
        message:
          'The policy carries a maintenance amount and says maintenance does not apply. One of the two is wrong.',
      });
    }

    // A cap of "null" on a CAPPED policy is not a cap. It reads as unlimited to anything that
    // trusts the field, which is the failure mode this whole subsystem exists to prevent.
    if (p.onlineFeePolicy === 'CAPPED' && p.onlineFeeCapMinor == null) {
      blockers.push({
        code: 'CAP_MISSING',
        message:
          'The online fee is CAPPED but no maximum is recorded. Record the amount, or choose a policy that does not need one.',
      });
    }

    // A rate row — one written for a specific seat class — exists to state a maximum. Without
    // one it silently becomes a row that permits any price for that class.
    if (p.seatCategory && p.ticketPriceMaxMinor == null) {
      blockers.push({
        code: 'NO_CEILING',
        message: `This policy is written for seat class ${p.seatCategory} but records no maximum ticket price, so it would permit any price for that class.`,
      });
    }

    const clash = await this.findAmbiguity(p as unknown as PolicyRow);
    if (clash) {
      blockers.push({
        code: 'AMBIGUOUS',
        message: `Activating this would make pricing ambiguous: "${clash.regulatoryReference}" is already active with the same scope and specificity. Supersede or narrow one of them first.`,
      });
    }

    /*
      Has anybody actually read the order these numbers came from?

      `textReviewed` is false when values were transcribed from a summary rather than the
      order text. That is a perfectly reasonable state for QA — it is how the Andhra Pradesh
      table exists today — and an unacceptable one for production, where the platform would be
      enforcing prices nobody has checked against the source.

      Deliberately a hard block in production with NO override parameter. An override that
      exists only here would be an informal bypass invented for the convenience of the person
      being blocked, which is the opposite of an audit trail.
    */
    const doc = p.regulatoryDocumentId
      ? await this.prisma.regulatoryDocument.findUnique({ where: { id: p.regulatoryDocumentId } })
      : await this.prisma.regulatoryDocument.findUnique({
          where: { reference: p.regulatoryReference },
        });
    const appEnv = (process.env.APP_ENV ?? '').toLowerCase();
    const isProduction = appEnv === 'production' || appEnv === 'prod';
    if (!doc?.textReviewed) {
      const message = doc
        ? `The order "${doc.reference}" has not been reviewed against its source text (textReviewed is false), so these rates are transcribed rather than verified.`
        : `No regulatory document is recorded for "${p.regulatoryReference}", so there is nothing recording whether these rates were checked against the order.`;
      if (isProduction) {
        blockers.push({
          code: 'TEXT_NOT_REVIEWED',
          message: `${message} Production activation is refused until it is.`,
        });
      } else {
        warnings.push({ code: 'TEXT_NOT_REVIEWED', message });
      }
    }

    return { ok: blockers.length === 0, blockers, warnings };
  }

  async activate(actorUserId: string, id: string) {
    const preflight = await this.activationPreflight(id);
    if (!preflight.ok) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        preflight.blockers.map((b) => b.message).join(' '),
        HttpStatus.CONFLICT,
      );
    }

    const row = await this.prisma.cinemaPricingPolicy.update({
      where: { id },
      data: { status: 'ACTIVE' },
    });
    // Listings stop quoting all-in prices in this market at once (advertised-price.service).
    invalidateAdvertisedPrices();
    await this.audit.record({
      actorUserId,
      action: 'CINEMA_PRICING_POLICY_ACTIVATED',
      entityType: 'CinemaPricingPolicy',
      entityId: id,
      metadata: {
        regulatoryReference: row.regulatoryReference,
        effectiveFrom: row.effectiveFrom.toISOString(),
        // What was known and accepted at the moment of activation. An unreviewed order is a
        // warning outside production; recording it means the decision is auditable rather
        // than merely permitted.
        acceptedWarnings: preflight.warnings.map((w) => w.code),
        // Worth recording loudly: this can be the moment a whole country starts failing
        // closed for unclassified cinemas.
        note: 'Cinemas in this scope now resolve against it; unclassified ones fail closed.',
      },
    });
    return row;
  }

  /**
   * Replace an ACTIVE policy with a new version, preserving the old one.
   *
   * The old row becomes SUPERSEDED and keeps every value it had. The new row carries
   * `version + 1` and a link back, so a lineage can be walked from any booking's snapshot.
   */
  async supersede(actorUserId: string, id: string, input: PolicyInput) {
    const old = await this.mustFind(id);
    if (old.status !== 'ACTIVE') {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `Only an ACTIVE policy can be superseded. This one is ${old.status}.`,
        HttpStatus.CONFLICT,
      );
    }

    const replaced = await this.prisma.$transaction(async (tx) => {
      /*
        Both writes or neither. A superseded old row with no replacement leaves the scope
        uncovered, and every cinema in it fails closed until somebody notices — which is
        safe, but is an outage nobody chose.
      */
      await tx.cinemaPricingPolicy.update({
        where: { id },
        data: { status: 'SUPERSEDED', effectiveTo: input.effectiveFrom },
      });
      const row = await tx.cinemaPricingPolicy.create({
        data: { ...input, status: 'ACTIVE', version: old.version + 1, supersedesId: old.id },
      });
      await this.audit.record({
        actorUserId,
        action: 'CINEMA_PRICING_POLICY_SUPERSEDED',
        entityType: 'CinemaPricingPolicy',
        entityId: old.id,
        metadata: {
          replacedBy: row.id,
          fromVersion: old.version,
          toVersion: row.version,
          regulatoryReference: row.regulatoryReference,
        },
      });
      return row;
    });
    invalidateAdvertisedPrices();
    return replaced;
  }

  /** Withdraw a policy without replacing it. The scope then fails closed, deliberately. */
  async disable(actorUserId: string, id: string) {
    const existing = await this.mustFind(id);
    const row = await this.prisma.cinemaPricingPolicy.update({
      where: { id },
      data: { status: 'DISABLED' },
    });
    invalidateAdvertisedPrices();
    await this.audit.record({
      actorUserId,
      action: 'CINEMA_PRICING_POLICY_DISABLED',
      entityType: 'CinemaPricingPolicy',
      entityId: id,
      metadata: {
        previousStatus: existing.status,
        note: 'Cinemas in this scope now resolve nothing and will refuse online sales.',
      },
    });
    return row;
  }

  /**
   * What would apply to a given cinema right now, and why.
   *
   * The screen an admin opens when an organizer says "why can't I publish?". It answers with
   * the resolver's own explanation rather than a second implementation of the same logic.
   */
  async inspect(query: {
    country: string;
    region?: string | null;
    district?: string | null;
    city?: string | null;
    currency?: string | null;
    localBodyType?: PolicyRow['localBodyType'];
    cinemaFormat?: PolicyRow['cinemaFormat'];
    climateType?: PolicyRow['climateType'];
    seatCategory?: string | null;
    at?: Date;
  }) {
    const active = (await this.prisma.cinemaPricingPolicy.findMany({
      where: { status: 'ACTIVE' },
    })) as unknown as PolicyRow[];
    const resolution = resolvePolicy(active, {
      country: query.country,
      region: query.region ?? null,
      district: query.district ?? null,
      city: query.city ?? null,
      currency: query.currency ?? 'INR',
      localBodyType: query.localBodyType ?? null,
      cinemaFormat: query.cinemaFormat ?? null,
      climateType: query.climateType ?? null,
      seatCategories: query.seatCategory ? [query.seatCategory] : [],
      at: query.at ?? new Date(),
    });
    return {
      status: resolution.status,
      explanation: resolution.explanation,
      policy: resolution.policy,
    };
  }

  private async mustFind(id: string) {
    const row = await this.prisma.cinemaPricingPolicy.findUnique({ where: { id } });
    if (!row) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Policy not found.', HttpStatus.NOT_FOUND);
    }
    return row;
  }

  /**
   * An ACTIVE policy with the identical scope AND the same specificity as the candidate.
   *
   * Same specificity is the test, not same fields: two rules that are equally specific are
   * exactly the pair the resolver cannot choose between. A narrower or broader neighbour is
   * fine — precedence handles it.
   */
  private async findAmbiguity(candidate: PolicyRow) {
    const actives = (await this.prisma.cinemaPricingPolicy.findMany({
      where: {
        status: 'ACTIVE',
        country: candidate.country,
        region: candidate.region,
        district: candidate.district,
        city: candidate.city,
        localBodyType: candidate.localBodyType,
        cinemaFormat: candidate.cinemaFormat,
        climateType: candidate.climateType,
        seatCategory: candidate.seatCategory,
      },
    })) as unknown as PolicyRow[];

    const want = specificity(candidate);
    return (
      actives.find(
        (a) =>
          specificity(a) === want &&
          // Overlapping in TIME as well as in scope. Two policies for one state that never
          // coexist are a schedule, not a clash.
          (!a.effectiveTo || a.effectiveTo > candidate.effectiveFrom) &&
          (!candidate.effectiveTo || candidate.effectiveTo > a.effectiveFrom),
      ) ?? null
    );
  }
}

import { CinemaPricingPoliciesService, policyListWhere } from './cinema-pricing-policies.service';

/**
 * The admin list of cinema pricing policies, filtered by jurisdiction.
 *
 * QA, 2026-11: choosing United States still listed the Andhra Pradesh policies, because the list
 * endpoint took no filters at all. The page's country, state and city now reach the server, and
 * the server applies the same scope test the resolver does: a field matches when it is the
 * wildcard or equals the chosen place, case-insensitively.
 *
 * The rows below stand in for the table; `matches` evaluates the Prisma `where` this service
 * builds against them, so the test reads the real filter rather than a copy of it.
 */

type Row = {
  id: string;
  country: string;
  region: string;
  district: string;
  city: string;
  localBodyType: string | null;
  cinemaFormat: string | null;
  climateType: string | null;
  seatCategory: string | null;
};

const policy = (id: string, scope: Partial<Row>): Row => ({
  id,
  country: '*',
  region: '*',
  district: '*',
  city: '*',
  localBodyType: null,
  cinemaFormat: null,
  climateType: null,
  seatCategory: null,
  ...scope,
});

const ROWS: Row[] = [
  policy('ap-state', {
    country: 'India',
    region: 'Andhra Pradesh',
    localBodyType: 'MUNICIPAL_CORPORATION',
    cinemaFormat: 'MULTIPLEX',
    climateType: 'AC',
    seatCategory: 'REGULAR',
  }),
  policy('ap-vijayawada', { country: 'India', region: 'Andhra Pradesh', city: 'Vijayawada' }),
  policy('tg-state', { country: 'India', region: 'Telangana', seatCategory: 'RECLINER' }),
  policy('india-wide', { country: 'india' }),
];

/* A minimal evaluator for the `where` shapes `policyListWhere` produces. */
type Where = Record<string, unknown>;
function matches(row: Row, where: Where): boolean {
  if (Array.isArray(where.AND)) return (where.AND as Where[]).every((w) => matches(row, w));
  if (Array.isArray(where.OR)) return (where.OR as Where[]).some((w) => matches(row, w));
  return Object.entries(where).every(([field, cond]) => {
    const value = row[field as keyof Row];
    if (typeof cond === 'string') return value === cond;
    const c = cond as { equals: string; mode?: string };
    return c.mode === 'insensitive'
      ? String(value).toLowerCase() === c.equals.toLowerCase()
      : value === c.equals;
  });
}

const listed = (q: Parameters<typeof policyListWhere>[0]) =>
  ROWS.filter((r) => matches(r, policyListWhere(q) as Where)).map((r) => r.id);

describe('policyListWhere', () => {
  it('applies no filter when no place is chosen', () => {
    expect(policyListWhere({})).toEqual({});
    expect(policyListWhere({ country: '  ', region: '', city: null })).toEqual({});
    expect(listed({})).toHaveLength(ROWS.length);
  });

  it('lists nothing for the United States, where no policy claims anything', () => {
    expect(listed({ country: 'United States' })).toEqual([]);
    expect(listed({ country: 'United States', region: 'Idaho' })).toEqual([]);
  });

  it('lists every India policy for India, in any letter case', () => {
    expect(listed({ country: 'India' })).toEqual([
      'ap-state',
      'ap-vijayawada',
      'tg-state',
      'india-wide',
    ]);
    expect(listed({ country: 'INDIA' })).toHaveLength(4);
  });

  it('under Telangana lists Telangana and nationwide policies, never Andhra Pradesh ones', () => {
    expect(listed({ country: 'India', region: 'Telangana' })).toEqual(['tg-state', 'india-wide']);
  });

  it('under Andhra Pradesh lists the state, its cities and nationwide policies', () => {
    expect(listed({ country: 'India', region: 'Andhra Pradesh' })).toEqual([
      'ap-state',
      'ap-vijayawada',
      'india-wide',
    ]);
  });

  it('a city narrows to the policies that would apply there', () => {
    expect(listed({ country: 'India', region: 'Andhra Pradesh', city: 'vijayawada' })).toEqual([
      'ap-state',
      'ap-vijayawada',
      'india-wide',
    ]);
    expect(listed({ country: 'India', region: 'Andhra Pradesh', city: 'Guntur' })).toEqual([
      'ap-state',
      'india-wide',
    ]);
  });

  it('Vijayawada under Telangana does not pull in the Vijayawada policy', () => {
    expect(listed({ country: 'India', region: 'Telangana', city: 'Vijayawada' })).toEqual([
      'tg-state',
      'india-wide',
    ]);
  });
});

describe('CinemaPricingPoliciesService.list', () => {
  const CINEMAS = [
    // Venue is the place record; the cinema's own columns fill a gap in an old row.
    {
      city: 'x',
      country: null,
      region: null,
      venue: { city: 'Vijayawada', region: 'AP', country: 'IN' },
    },
    { city: 'Guntur', country: 'India', region: 'Andhra Pradesh', venue: null },
    { city: 'Hyderabad', country: 'India', region: 'Telangana', venue: null },
    { city: 'Boise', country: 'United States', region: 'Idaho', venue: null },
  ];

  const make = () => {
    const findMany = jest.fn(async (args: { where?: Where; skip?: number; take?: number }) => {
      const rows = ROWS.filter((r) => matches(r, (args.where ?? {}) as Where));
      return args.take != null ? rows.slice(args.skip ?? 0, (args.skip ?? 0) + args.take) : rows;
    });
    const count = jest.fn(
      async (args: { where?: Where }) =>
        ROWS.filter((r) => matches(r, (args.where ?? {}) as Where)).length,
    );
    const svc = new CinemaPricingPoliciesService(
      {
        cinemaPricingPolicy: { findMany, count },
        cinema: { findMany: jest.fn().mockResolvedValue(CINEMAS) },
      } as never,
      { record: jest.fn() } as never,
    );
    return { svc, findMany };
  };

  it('without a page returns the plain array the overview summary counts', async () => {
    const { svc } = make();
    const rows = await svc.list();
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(ROWS.length);
  });

  it('pages the filtered list and reports the total', async () => {
    const { svc } = make();
    const res = await svc.list({ country: 'India', page: 2, pageSize: 3 });
    expect(res.data.map((r) => r.id)).toEqual(['india-wide']);
    expect(res.meta).toEqual({ page: 2, pageSize: 3, total: 4, totalPages: 2 });
  });

  it('for the United States: nothing listed, no classification questions, no cities', async () => {
    const { svc } = make();
    const res = await svc.list({ country: 'United States', region: 'Idaho', page: 1 });
    expect(res.data).toEqual([]);
    expect(res.meta.total).toBe(0);
    expect(res.facets.countryHasPolicies).toBe(false);
    expect(res.facets.classifications).toEqual({
      localBodyType: false,
      cinemaFormat: false,
      climateType: false,
      seatCategories: [],
    });
    // Boise has a cinema, but there is no policy in the country to ask about it.
    expect(res.facets.cities).toEqual(['Boise']);
  });

  it('offers only the cities in the chosen state', async () => {
    const { svc } = make();
    const ap = await svc.list({ country: 'India', region: 'Andhra Pradesh', page: 1 });
    expect(ap.facets.cities).toEqual(['Guntur', 'Vijayawada']);
    const tg = await svc.list({ country: 'India', region: 'Telangana', page: 1 });
    expect(tg.facets.cities).toEqual(['Hyderabad']);
  });

  it('offers no cities until a state is chosen', async () => {
    const { svc } = make();
    const res = await svc.list({ country: 'India', page: 1 });
    expect(res.facets.cities).toEqual([]);
  });

  it('asks the classification questions India policies price by', async () => {
    const { svc } = make();
    const res = await svc.list({ country: 'India', region: 'Telangana', page: 1 });
    expect(res.facets.countryHasPolicies).toBe(true);
    expect(res.facets.classifications).toEqual({
      localBodyType: true,
      cinemaFormat: true,
      climateType: true,
      seatCategories: ['RECLINER', 'REGULAR'],
    });
  });
});

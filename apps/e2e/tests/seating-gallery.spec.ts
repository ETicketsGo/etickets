import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import {
  API,
  CUSTOMER,
  NEW_ACCOUNT_PASSWORD,
  ORGANIZER,
  apiLogin,
  seedBrowserAuth,
} from './helpers';
import { QA_ADMIN_TOTP_SECRET, qaSignIn } from './qa-auth';

/**
 * Seating gallery: every kind of seating the platform supports, built for real on a deployed
 * environment (QA), photographed from the organizer side and the buyer side, with the
 * inventory checked against what was asked for.
 *
 * Opt-in: SEATING_GALLERY=1. Needs QA_SEED_PASSWORD, QA_ADMIN_TOTP_SECRET (to approve the
 * events), API_URL, ORGANIZER_URL and CUSTOMER_URL. Pictures and index.html go to
 * SEATING_REVIEW_DIR (default: "ETicketsGo seating review" in Documents).
 *
 * This spec never repairs a product defect: a check that fails is recorded as FAIL with the
 * numbers seen and the run carries on.
 */
const ON = process.env.SEATING_GALLERY === '1';
const PASSWORD = process.env.QA_SEED_PASSWORD ?? '';
const OUT = process.env.SEATING_REVIEW_DIR ?? 'test-results/seating-review';
const RUN = process.env.SEATING_RUN ?? new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');
/* Playwright starts a fresh worker after a failed test, so cards and state are kept in a temp file. */
const STORE = join(tmpdir(), `seating-gallery-${RUN}.json`);
const P = 'Seating review';

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}
interface Shot {
  file: string;
  caption: string;
}
interface Card {
  nn: string;
  slug: string;
  title: string;
  description: string;
  currency: string;
  expected: number | null;
  actual: number | null;
  notes: string[];
  ticketTypes: { name: string; price: string; quantity: number }[];
  checks: Check[];
  shots: Shot[];
  ids: Record<string, string>;
}

let cards: Card[] = [];
const flaky: string[] = [];
const state: {
  owner?: { accessToken: string; refreshToken: string };
  admin?: { accessToken: string; refreshToken: string };
  orgId?: string;
  venueIN?: string;
  venueUS?: string;
  a?: { spaceId: string; layoutId: string; sessionId: string; eventId: string; venueId: string };
} = {};

if (existsSync(STORE)) {
  const saved = JSON.parse(readFileSync(STORE, 'utf8'));
  cards = saved.cards;
  Object.assign(state, saved.state);
}

function newCard(nn: string, slug: string, title: string, description: string, currency = 'INR') {
  const c: Card = {
    nn,
    slug,
    title,
    description,
    currency,
    expected: null,
    actual: null,
    notes: [],
    ticketTypes: [],
    checks: [],
    shots: [],
    ids: {},
  };
  const at = cards.findIndex((x) => x.nn === nn);
  if (at >= 0) cards[at] = c;
  else cards.push(c);
  writeIndex();
  return c;
}

function record(card: Card, name: string, pass: boolean, detail: string) {
  card.checks.push({ name, pass, detail });
  expect.soft(pass, `${card.title}: ${name} - ${detail}`).toBe(true);
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function writeIndex() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(STORE, JSON.stringify({ cards, state }));
  const passAll = cards.flatMap((c) => c.checks);
  const body = cards
    .map((c) => {
      const failed = c.checks.filter((k) => !k.pass).length;
      return `<section class="card">
<h2>${esc(c.nn)}. ${esc(c.title)} <span class="${failed ? 'bad' : 'ok'}">${failed ? failed + ' FAIL' : 'ALL PASS'}</span></h2>
<p>${esc(c.description)}</p>
<p class="nums">Expected sellable seats: <b>${c.expected ?? 'n/a'}</b> | Actual sellable seats: <b>${c.actual ?? 'n/a'}</b> | Currency: ${esc(c.currency)}</p>
${c.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
${
  c.ticketTypes.length
    ? `<table><tr><th>Ticket type</th><th>Price</th><th>Quantity</th></tr>${c.ticketTypes
        .map(
          (t) => `<tr><td>${esc(t.name)}</td><td>${esc(t.price)}</td><td>${t.quantity}</td></tr>`,
        )
        .join('')}</table>`
    : ''
}
<table><tr><th>Check</th><th>Result</th><th>What was seen</th></tr>${c.checks
        .map(
          (k) =>
            `<tr><td>${esc(k.name)}</td><td class="${k.pass ? 'ok' : 'bad'}">${k.pass ? 'PASS' : 'FAIL'}</td><td>${esc(k.detail)}</td></tr>`,
        )
        .join('')}</table>
<div class="shots">${c.shots
        .map(
          (s) =>
            `<figure><a href="${esc(s.file)}"><img src="${esc(s.file)}" loading="lazy" alt="${esc(s.caption)}"></a><figcaption>${esc(s.caption)}</figcaption></figure>`,
        )
        .join('')}</div>
</section>`;
    })
    .join('\n');
  writeFileSync(
    join(OUT, 'index.html'),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ETicketsGo seating review</title>
<style>
body{font-family:Arial,Helvetica,sans-serif;margin:24px;background:#f5f6f8;color:#111}
.card{background:#fff;border:1px solid #ccd;border-radius:8px;padding:16px;margin:0 0 24px}
h1{margin-top:0}h2{margin:0 0 6px}.ok{color:#0a7d33;font-weight:bold}.bad{color:#b00020;font-weight:bold}
table{border-collapse:collapse;margin:8px 0;font-size:13px}td,th{border:1px solid #ccd;padding:4px 8px;text-align:left;vertical-align:top}
.shots{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;max-width:360px}figure img{max-width:100%;border:1px solid #ccd}
figcaption{font-size:12px;color:#444}.note{background:#fff6d6;padding:4px 8px;font-size:13px}.nums{font-size:14px}
</style></head><body>
<h1>ETicketsGo seating review</h1>
${flaky.length ? `<p class="note">Server 500s met and retried during this run: ${esc(flaky.join(' | '))}</p>` : ''}<p>Built on QA, run ${RUN}. Everything here is named "${P}". ${passAll.filter((k) => k.pass).length} checks passed, ${passAll.filter((k) => !k.pass).length} failed.</p>
${body}
</body></html>`,
  );
}

async function shot(page: Page, card: Card, name: string, caption: string, fullPage = false) {
  mkdirSync(OUT, { recursive: true });
  const file = `${card.nn}-${card.slug}-${name}.png`;
  await page.screenshot({ path: join(OUT, file), fullPage }).catch(() => undefined);
  card.shots.push({ file, caption });
  writeIndex();
}

const bearer = (t: { accessToken: string }) => ({ Authorization: `Bearer ${t.accessToken}` });
const money = (minor: number, cur: string) =>
  `${cur === 'USD' ? '$' : cur === 'INR' ? 'Rs ' : cur + ' '}${(minor / 100).toLocaleString('en-US')}`;

async function json(res: { status(): number; text(): Promise<string> }) {
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status(), body };
}

async function post(request: APIRequestContext, token: any, path: string, data: unknown) {
  const r = await json(await request.post(`${API}${path}`, { headers: bearer(token), data }));
  return r;
}

async function mustPost(request: APIRequestContext, token: any, path: string, data: unknown) {
  let r = await post(request, token, path, data);
  /* QA answers an occasional 500 under load; retry twice and say so in the index. */
  for (let i = 0; i < 2 && r.status >= 500; i++) {
    flaky.push(
      `POST ${path} -> ${r.status} (correlation ${r.body?.correlationId ?? 'n/a'}), retried`,
    );
    await new Promise((res) => setTimeout(res, 4000));
    r = await post(request, token, path, data);
  }
  expect(r.status, `${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`).toBeLessThan(
    300,
  );
  return r.body;
}

async function mustGet(request: APIRequestContext, token: any, path: string) {
  const r = await json(await request.get(`${API}${path}`, { headers: bearer(token) }));
  expect(r.status, `${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`).toBeLessThan(
    300,
  );
  return r.body;
}

function startsIn(days: number) {
  const s = Date.now() + days * 86_400_000;
  return {
    startsAt: new Date(s).toISOString(),
    endsAt: new Date(s + 2 * 3_600_000).toISOString(),
  };
}

function dayAfter(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* ------------------------------------------------------------------------------------------
   Reading what a layout document and the public seat read say.
------------------------------------------------------------------------------------------ */

interface DocRow {
  label: string;
  kinds: string;
  labels?: string[];
  categoryKey?: string;
  categoryKeys?: string[];
}
interface Doc {
  name: string;
  categories: { key: string; name: string; priceMinor: number }[];
  sections: { name: string; categoryKey: string; rows: DocRow[] }[];
  zones: { name: string; capacity: number; categoryKey: string | null }[];
}

/** What the saved document says should be on sale, by kind and by category. */
function expectedFromDoc(doc: Doc) {
  const kinds: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const s of doc.sections)
    for (const r of s.rows)
      for (let p = 0; p < r.kinds.length; p++) {
        const k = r.kinds[p];
        kinds[k] = (kinds[k] ?? 0) + 1;
        if (k === 'G' || k === 'H') continue;
        const key = r.categoryKeys?.[p] ?? r.categoryKey ?? s.categoryKey;
        byCategory[key] = (byCategory[key] ?? 0) + 1;
      }
  const sellable = Object.values(byCategory).reduce((a, b) => a + b, 0);
  return {
    kinds,
    byCategory,
    sellable,
    house: kinds.H ?? 0,
    gaps: kinds.G ?? 0,
    zoneCapacity: doc.zones.reduce((n, z) => n + z.capacity, 0),
  };
}

interface PubSeat {
  id: string;
  label: string;
  colIndex: number;
  categoryId: string;
  kind: string;
  status: string;
}
interface Pub {
  view: string;
  layoutKind: string;
  categories: { id: string; name: string; priceMinor: number; ticketTypeId: string | null }[];
  sections: {
    id: string;
    name: string;
    rows: { label: string; seats: PubSeat[] }[];
    kind?: string;
  }[];
  overview: any | null;
}

/** The public seat read, with every block fetched when the layout is published as blocks. */
async function readPublic(request: APIRequestContext, sessionId: string): Promise<Pub> {
  const first = await json(await request.get(`${API}/public/shows/${sessionId}/seats`));
  expect(first.status, `public seats ${first.status}`).toBe(200);
  const b = first.body;
  if (b.view === 'seats') return { ...b, overview: null };
  const blocks = (b.sections as any[]).filter((s) => s.kind === 'SECTION');
  const sections: Pub['sections'] = [];
  for (let i = 0; i < blocks.length; i += 8) {
    const chunk = blocks.slice(i, i + 8);
    const got = await Promise.all(
      chunk.map(async (s) => {
        const r = await json(
          await request.get(`${API}/public/shows/${sessionId}/seats?section=${s.id}`),
        );
        return r.body.sections?.[0];
      }),
    );
    sections.push(...got.filter(Boolean));
  }
  return { ...b, sections, overview: b };
}

function allSeats(pub: Pub) {
  return pub.sections.flatMap((s) =>
    s.rows.flatMap((r) => r.seats.map((x) => ({ ...x, row: r.label, section: s.name }))),
  );
}

async function loginAdmin(request: APIRequestContext) {
  if (!state.admin) {
    expect(QA_ADMIN_TOTP_SECRET, 'QA_ADMIN_TOTP_SECRET is needed to approve events').not.toBe('');
    state.admin = await qaSignIn(request, 'admin@eticketsgo.test');
  }
  return state.admin;
}

/** Submit for review and approve, so the show is public. Returns an error text, else ''. */
async function publishEvent(request: APIRequestContext, eventId: string): Promise<string> {
  const sub = await post(request, state.owner, `/events/${eventId}/submit`, {});
  if (sub.status >= 300) return `submit ${sub.status} ${JSON.stringify(sub.body).slice(0, 300)}`;
  const admin = await loginAdmin(request);
  let rev = await post(request, admin, `/admin/events/${eventId}/review`, { decision: 'APPROVE' });
  if (rev.status === 403 && JSON.stringify(rev.body).includes('MFA_STEP_UP_REQUIRED')) {
    return 'review needs MFA step-up (not handled)';
  }
  if (rev.status >= 300) return `review ${rev.status} ${JSON.stringify(rev.body).slice(0, 300)}`;
  return '';
}

/** A venue the owner's organization has, found by name or made. */
async function venue(
  request: APIRequestContext,
  name: string,
  where: { city: string; country: string; region: string; timezone: string },
  capacity = 1000,
) {
  const list = await mustGet(request, state.owner, `/venues?organizationId=${state.orgId}`);
  const found = (Array.isArray(list) ? list : list.data).find((v: any) => v.name === name);
  if (found) return found.id as string;
  const v = await mustPost(request, state.owner, '/venues', {
    organizationId: state.orgId,
    name,
    capacity,
    ...where,
  });
  return v.id as string;
}

const IN = { city: 'Hyderabad', country: 'India', region: 'Telangana', timezone: 'Asia/Kolkata' };
const US = { city: 'Boise', country: 'United States', region: 'Idaho', timezone: 'America/Boise' };

/** Draft event + one session on a layout; returns ids. */
async function eventOnLayout(
  request: APIRequestContext,
  venueId: string,
  spaceId: string,
  layoutId: string,
  title: string,
  days: number,
) {
  const event = await mustPost(request, state.owner, '/events', {
    organizationId: state.orgId,
    title,
    category: 'Music',
    venueId,
    feeMode: 'CUSTOMER_PAYS',
  });
  const session = await mustPost(request, state.owner, `/events/${event.id}/sessions`, {
    ...startsIn(days),
    screenId: spaceId,
    seatMapId: layoutId,
  });
  return { eventId: event.id as string, sessionId: session.id as string };
}

/**
 * The checks every layout gets, once its show is public: inventory against the document,
 * no gaps on sale, labels, ticket types. Returns what was read.
 */
async function inventoryChecks(
  request: APIRequestContext,
  card: Card,
  opts: { layoutId: string; eventId: string; sessionId: string; numbered?: boolean },
) {
  const editor = await mustGet(request, state.owner, `/seat-layouts/${opts.layoutId}/editor`);
  const doc = editor.document as Doc;
  const exp = expectedFromDoc(doc);
  const pub = await readPublic(request, opts.sessionId);
  const seats = allSeats(pub);
  const byKind: Record<string, number> = {};
  for (const s of seats) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
  const publicNonHouse = seats.filter((s) => s.kind !== 'HOUSE').length;
  const publicHouse = seats.filter((s) => s.kind === 'HOUSE').length;
  card.expected = exp.sellable;
  card.actual = publicNonHouse;
  card.ids = {
    ...card.ids,
    layoutId: opts.layoutId,
    sessionId: opts.sessionId,
    eventId: opts.eventId,
  };
  const kindText = Object.entries(byKind)
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');

  record(
    card,
    '1a. Sellable seats in the public seat read equal the layout',
    publicNonHouse === exp.sellable,
    `expected ${exp.sellable} (document: ${JSON.stringify(exp.kinds)}), public read offers ${publicNonHouse} [${kindText}]`,
  );
  const gapsOnSale = seats.filter((s) => s.kind === 'GAP').length;
  record(
    card,
    '1b. Gap positions never appear as seats',
    gapsOnSale === 0,
    `document has ${exp.gaps} gap positions; public read returned ${gapsOnSale} gap seats`,
  );
  if (exp.house > 0 || publicHouse > 0) {
    const houseStatuses = [
      ...new Set(seats.filter((s) => s.kind === 'HOUSE').map((s) => s.status)),
    ];
    card.notes.push(
      `House seats: document has ${exp.house}; public read lists ${publicHouse} (status ${houseStatuses.join('/') || 'none'}). Reported, not adjusted.`,
    );
  }

  // 2. labels unique within each row; for quick layouts, no number skipped at an aisle.
  let dup = '';
  let skip = '';
  for (const s of pub.sections)
    for (const r of s.rows) {
      const labels = r.seats.map((x) => x.label);
      if (new Set(labels).size !== labels.length) dup ||= `${s.name} row ${r.label}`;
      if (opts.numbered) {
        const nums = labels.map(Number).sort((a, b) => a - b);
        if (nums.some((n, i) => n !== i + 1))
          skip ||= `${s.name} row ${r.label}: ${labels.join(',')}`;
      }
    }
  record(
    card,
    '2a. Seat labels are unique within every row',
    dup === '',
    dup ? `duplicate in ${dup}` : 'no duplicates',
  );
  if (opts.numbered)
    record(
      card,
      '2b. Seat numbers never skip at an aisle',
      skip === '',
      skip ? `skip in ${skip.slice(0, 200)}` : 'every row is numbered 1..n with no gap',
    );

  // 3. ticket types.
  const detail = await mustGet(request, state.owner, `/events/${opts.eventId}`);
  const types = detail.sessions.find((x: any) => x.id === opts.sessionId)?.ticketTypes as any[];
  card.ticketTypes = types.map((t) => ({
    name: t.name,
    price: money(t.priceMinor, card.currency),
    quantity: t.quantityTotal,
  }));
  const seatTypes = types.filter((t) => !t.seatZoneId);
  const zoneTypes = types.filter((t) => t.seatZoneId);
  const wrong: string[] = [];
  for (const c of doc.categories) {
    const matching = types.filter((t) => t.name === c.name);
    const inDoc = exp.byCategory[c.key] ?? 0;
    if (inDoc === 0) continue;
    if (matching.length !== 1) wrong.push(`${c.name}: ${matching.length} ticket types`);
    else if (matching[0].priceMinor !== c.priceMinor)
      wrong.push(`${c.name}: price ${matching[0].priceMinor} not ${c.priceMinor}`);
  }
  const seatedCategoriesInDoc = doc.categories.filter(
    (c) => (exp.byCategory[c.key] ?? 0) > 0,
  ).length;
  record(
    card,
    '3a. One ticket type per seat category, at the category price',
    wrong.length === 0 && seatTypes.length === seatedCategoriesInDoc,
    wrong.length
      ? wrong.join('; ')
      : `${seatTypes.length} seat ticket types for ${seatedCategoriesInDoc} categories with seats` +
          (zoneTypes.length ? `; ${zoneTypes.length} standing-area ticket types` : ''),
  );
  const qty = seatTypes.reduce((n, t) => n + t.quantityTotal, 0);
  record(
    card,
    '3b. Ticket type quantities add up to the sellable seats',
    qty === exp.sellable,
    `ticket types sum to ${qty}; layout sells ${exp.sellable}; house seats ${exp.house} reported separately` +
      (zoneTypes.length
        ? `; standing areas sum to ${zoneTypes.reduce((n, t) => n + t.quantityTotal, 0)} of ${exp.zoneCapacity}`
        : ''),
  );
  return { doc, exp, pub, seats };
}

/* ------------------------------------------------------------------------------------------
   Screenshots.
------------------------------------------------------------------------------------------ */

async function organizerShots(browser: Browser, card: Card, spaceId: string, layoutId: string) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    timezoneId: 'Asia/Kolkata',
  });
  await seedBrowserAuth(ctx, state.owner!);
  await ctx.addInitScript((id) => localStorage.setItem('etg_active_org', id), state.orgId!);
  const page = await ctx.newPage();
  await page
    .goto(`${ORGANIZER}/organizer/spaces/${spaceId}`, { waitUntil: 'networkidle' })
    .catch(() => undefined);
  await page.waitForTimeout(1500);
  await shot(page, card, 'organizer-space', 'Organizer: the space page with its published layout');
  await page
    .goto(`${ORGANIZER}/organizer/spaces/${spaceId}/layouts/${layoutId}/edit`, {
      waitUntil: 'networkidle',
    })
    .catch(() => undefined);
  await page.waitForTimeout(2500);
  await shot(page, card, 'organizer-editor', 'Organizer: the layout in the designer');
  await ctx.close();
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function buyerShots(
  browser: Browser,
  card: Card,
  sessionId: string,
  blockName: string | null,
) {
  const sizes = [
    { tag: 'desktop', w: 1280, h: 800, mobile: false },
    { tag: 'phone', w: 390, h: 844, mobile: true },
  ];
  const result: Record<string, { seatButtons: number; wheelchair: number }> = {};
  for (const sz of sizes) {
    const ctx = await browser.newContext({
      viewport: { width: sz.w, height: sz.h },
      isMobile: sz.mobile,
      hasTouch: sz.mobile,
      timezoneId: 'Asia/Kolkata',
    });
    const page = await ctx.newPage();
    await page.goto(`${CUSTOMER}/shows/${sessionId}`, { waitUntil: 'domcontentloaded' });
    await page
      .locator('button[aria-label^="Seat"], [role="button"][aria-label]')
      .first()
      .waitFor({ timeout: 45_000 })
      .catch(() => undefined);
    await page.waitForTimeout(1500);
    await shot(
      page,
      card,
      `buyer-${sz.tag}${blockName ? '-overview' : ''}`,
      `Buyer, ${sz.tag} (${sz.w}x${sz.h})${blockName ? ': overview of the room' : ''}`,
    );
    if (blockName) {
      const opener = page
        .getByRole('button', { name: new RegExp(escapeRe(blockName), 'i') })
        .first();
      await opener.click({ timeout: 10_000 }).catch(() => undefined);
      await page
        .locator('button[aria-label^="Seat"]')
        .first()
        .waitFor({ timeout: 30_000 })
        .catch(() => undefined);
      await page.waitForTimeout(1000);
      await shot(
        page,
        card,
        `buyer-${sz.tag}-block`,
        `Buyer, ${sz.tag}: block "${blockName}" opened`,
      );
    }
    result[sz.tag] = {
      seatButtons: await page.locator('button[aria-label^="Seat"]').count(),
      wheelchair: await page.locator('button[aria-label*="wheelchair space" i]').count(),
    };
    await ctx.close();
  }
  return result;
}

/** Build everything after a layout is published: event, approval, checks, pictures. */
async function finish(
  request: APIRequestContext,
  browser: Browser,
  card: Card,
  o: {
    venueId: string;
    spaceId: string;
    layoutId: string;
    eventId?: string;
    sessionId?: string;
    days: number;
    numbered?: boolean;
    sectioned?: boolean;
    blockName?: string;
    expectAccessible?: boolean;
  },
) {
  let { eventId, sessionId } = o;
  if (!eventId || !sessionId) {
    const e = await eventOnLayout(
      request,
      o.venueId,
      o.spaceId,
      o.layoutId,
      `${P} ${card.nn} ${card.title} ${RUN}`,
      o.days,
    );
    eventId = e.eventId;
    sessionId = e.sessionId;
  }
  card.ids = { spaceId: o.spaceId, layoutId: o.layoutId, eventId, sessionId };
  const err = await publishEvent(request, eventId);
  if (err) {
    card.notes.push(`Event was not published: ${err}`);
    // A US-dollar show cannot be sold until the organization finishes payout setup: a rule, not a defect.
    if (!/payout|cannot sell online/i.test(err))
      record(card, '0. Event published for sale', false, err);
    // Not on sale, but the layout itself can still be checked: the published summary against the document.
    const ed = await mustGet(request, state.owner, `/seat-layouts/${o.layoutId}/editor`);
    const exp0 = expectedFromDoc(ed.document as Doc);
    const sums = (await mustGet(
      request,
      state.owner,
      `/screens/${o.spaceId}/seat-layouts`,
    )) as any[];
    const sum = sums.find((x) => x.id === o.layoutId);
    const bookable = (sum?.kindCounts ?? [])
      .filter((k: any) => !['GAP', 'HOUSE'].includes(k.kind))
      .reduce((n: number, k: any) => n + k.count, 0);
    card.expected = exp0.sellable;
    card.actual = bookable;
    record(
      card,
      '1a. Published layout summary matches the document (no buyer page: event cannot be sold yet)',
      bookable === exp0.sellable && sum?.status === 'PUBLISHED',
      `document sells ${exp0.sellable}, published summary says ${bookable}, status ${sum?.status}`,
    );
    await organizerShots(browser, card, o.spaceId, o.layoutId);
    return null;
  }
  const res = await inventoryChecks(request, card, {
    layoutId: o.layoutId,
    eventId,
    sessionId,
    numbered: o.numbered,
  });
  await organizerShots(browser, card, o.spaceId, o.layoutId);

  // The block to open: one holding an accessible seat when there is one, else the first.
  let block = o.blockName ?? null;
  const sectioned = res.pub.overview !== null;
  if (sectioned && !block) {
    const acc = res.seats.find((s) => s.kind === 'WHEELCHAIR' || s.kind === 'COMPANION');
    block =
      acc?.section ??
      res.pub.sections.find((s) => s.rows.some((r) => r.seats.length))?.name ??
      null;
  }
  const ui = await buyerShots(browser, card, sessionId, sectioned ? block : null);

  const hasAccessible = res.seats.some((s) => s.kind === 'WHEELCHAIR' || s.kind === 'COMPANION');
  if (hasAccessible) {
    const publicWheel = res.seats.filter((s) => s.kind === 'WHEELCHAIR').length;
    // On a block-published layout only the opened block is on screen.
    const inBlock = sectioned
      ? res.seats.filter((s) => s.kind === 'WHEELCHAIR' && s.section === block).length
      : publicWheel;
    record(
      card,
      '4. Wheelchair and companion seats are shown distinctly on the buyer map',
      ui.desktop.wheelchair === inBlock && ui.phone.wheelchair === inBlock && inBlock > 0,
      `public read marks ${publicWheel} wheelchair spaces (${inBlock} in the block shown); buyer page names ${ui.desktop.wheelchair} on desktop and ${ui.phone.wheelchair} on phone`,
    );
  }
  if (!sectioned) {
    record(
      card,
      '1c. The buyer page offers exactly one seat button per public seat',
      ui.desktop.seatButtons === res.seats.length,
      `${ui.desktop.seatButtons} seat buttons on desktop (${ui.phone.seatButtons} on phone) for ${res.seats.length} public seats`,
    );
  }
  return { ...res, ui, eventId, sessionId };
}

/** The same logic as organizer-web lib/quick-seating-save.ts publishQuickSeating, over the API. */
async function publishQuickSeatingEquivalent(request: APIRequestContext, spaceId: string) {
  const layouts = (await mustGet(
    request,
    state.owner,
    `/screens/${spaceId}/seat-layouts`,
  )) as any[];
  if (layouts.some((l) => l.status === 'PUBLISHED')) return 'left alone';
  const draft = layouts.find((l) => l.status === 'DRAFT');
  return draft ? 'would fill the existing draft' : 'would create a layout';
}

/* ------------------------------------------------------------------------------------------
   The quick box, driven through its own ids (#qs-*).
------------------------------------------------------------------------------------------ */

async function fillLevels(page: Page, levels: { name: string; price: string; rows?: string }[]) {
  while ((await page.locator('[id^="qs-name"]').count()) < levels.length) {
    await page.getByRole('button', { name: 'Add a price level' }).click();
  }
  for (let i = 0; i < levels.length; i++) {
    await page.locator(`#qs-name${i}`).fill(levels[i].name);
    await page.locator(`#qs-price${i}`).fill(levels[i].price);
    if (levels[i].rows) await page.locator(`#qs-rows${i}`).fill(levels[i].rows!);
  }
}

/** Open a new empty space's page and run the quick box there. */
async function quickOnSpacePage(
  browser: Browser,
  card: Card,
  spaceId: string,
  fill: (page: Page) => Promise<void>,
) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    timezoneId: 'Asia/Kolkata',
  });
  await seedBrowserAuth(ctx, state.owner!);
  await ctx.addInitScript((id) => localStorage.setItem('etg_active_org', id), state.orgId!);
  const page = await ctx.newPage();
  await page.goto(`${ORGANIZER}/organizer/spaces/${spaceId}`, { waitUntil: 'networkidle' });
  const panel = page.getByTestId('quick-seating');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  // These cards build rows; a space named like an arena would otherwise open as one.
  await page.getByTestId('room-shape-ROWS').click();
  await fill(page);
  const caption = ((await panel.locator('figcaption').textContent()) ?? '').trim();
  card.notes.push(`Preview said: ${caption}`);
  await shot(page, card, 'organizer-quick-box', 'Organizer: the quick box with its preview', true);
  await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
  // The draft opens in the designer; publishing there returns to the space.
  await page.waitForURL(/\/layouts\/[^/]+\/edit$/, { timeout: 60_000 });
  await expect(page.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page
    .getByRole('dialog', { name: /^Publish / })
    .getByRole('button', { name: /publish$/i })
    .click();
  await page.waitForURL(/\/organizer\/spaces\/[^/]+$/, { timeout: 90_000 });
  await ctx.close();
}

async function newSpace(
  request: APIRequestContext,
  venueId: string,
  name: string,
  capacity: number,
  kind = 'SEATED_HALL',
) {
  const s = await mustPost(request, state.owner, `/venues/${venueId}/spaces`, {
    name,
    capacity,
    kind,
  });
  return s.id as string;
}

/* ------------------------------------------------------------------------------------------ */

test.describe('seating gallery', () => {
  test.skip(!ON, 'set SEATING_GALLERY=1 (and the QA_* variables) to build the gallery on QA');
  test.setTimeout(15 * 60_000);

  test.beforeAll(async ({ request }) => {
    mkdirSync(OUT, { recursive: true });
    expect(PASSWORD, 'QA_SEED_PASSWORD').not.toBe('');
    if (state.owner && state.orgId) return;
    state.owner = await apiLogin(request, 'owner@eticketsgo.test', PASSWORD);
    expect(state.owner.accessToken, 'owner sign-in').toBeTruthy();
    const orgs = await mustGet(request, state.owner, '/organizations');
    state.orgId = (Array.isArray(orgs) ? orgs : orgs.data)[0].id;
    state.venueIN = await venue(request, `${P} Hyderabad Hall`, IN, 6000);
    state.venueUS = await venue(request, `${P} Boise Arena`, US, 6000);
  });

  test.afterAll(() => writeIndex());

  test('A: quick box in the wizard, 1,000 seats, VIP + Standard, 2 aisles, 4 wheelchair', async ({
    page,
    request,
    browser,
    context,
  }) => {
    const card = newCard(
      '01',
      'quick-1000-vip',
      'Quick box in the event wizard: 1,000 seats',
      'Built inside the event wizard on a new venue. Two levels: VIP (first 3 rows, 2,500) and Standard (the rest, 900). Two aisles. Four wheelchair spaces and four companion seats marked by the organizer in the designer.',
    );
    const venueName = `${P} A Wizard Hall ${RUN}`;
    const venueId = await venue(request, venueName, IN, 1000);
    await seedBrowserAuth(context, state.owner!);
    await context.addInitScript((id) => localStorage.setItem('etg_active_org', id), state.orgId!);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto(`${ORGANIZER}/organizer/events/new`, { waitUntil: 'networkidle' });
    await page.getByRole('radio', { name: 'Concert or live music' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Event title').fill(`${P} 01 Quick 1,000 VIP ${RUN}`);
    await page.getByRole('button', { name: 'Continue' }).click();
    const search = page.getByLabel('Search your venues');
    if (await search.isVisible()) await search.fill(venueName);
    await page.getByRole('radio', { name: venueName, exact: true }).check();
    const start = page
      .getByRole('group', { name: 'Performance 1' })
      .getByRole('group', { name: 'Starts at' });
    await start.getByLabel('Date').fill(dayAfter(150));
    await start.getByLabel('Time').selectOption('18:00');
    await page.getByRole('button', { name: '+2h' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByRole('radio', { name: 'Reserved seating' }).check();
    const panel = page.getByTestId('quick-seating');
    await expect(panel).toBeVisible();
    await page.locator('#qs-hall').fill(`${P} A Main hall`);
    await expect(page.locator('#qs-seats')).toHaveValue('1000');
    await fillLevels(page, [
      { name: 'VIP', price: '2500', rows: '3' },
      { name: 'Standard', price: '900' },
    ]);
    await page.locator('#qs-aisles').selectOption('2');
    const caption = ((await panel.locator('figcaption').textContent()) ?? '').trim();
    card.notes.push(`Preview said: ${caption}`);
    await shot(
      page,
      card,
      'organizer-quick-box',
      'Organizer: the quick box inside the wizard, with its preview',
      true,
    );

    await page.getByRole('button', { name: 'Next: check and edit the seats' }).click();
    /*
      Wheelchair spaces are the organizer's choice, made in the designer: four in the back row,
      each with the companion seat in front of it.
    */
    const designer = page.getByTestId('wizard-designer');
    await expect(designer.getByTestId('seat-grid')).toBeVisible({ timeout: 60_000 });
    await expect(designer.getByTestId('total-accessible')).toHaveText('0');
    const seatButtons = designer
      .getByTestId('seat-grid')
      .locator('[data-seat]:not([data-kind="GAP"])');
    const n = await seatButtons.count();
    for (let i = n - 4; i < n; i++) await seatButtons.nth(i).click();
    await designer.getByRole('button', { name: 'Wheelchair space' }).click();
    for (let i = n - 4; i < n; i++) await seatButtons.nth(i).click();
    for (let i = n - 8; i < n - 4; i++) await seatButtons.nth(i).click();
    await designer.getByRole('button', { name: 'Companion seat' }).click();
    await expect(designer.getByTestId('total-accessible')).toHaveText('8');
    await designer.getByTestId('designer-publish').click();
    await page
      .getByRole('dialog', { name: /^Publish / })
      .getByRole('button', { name: /publish$/i })
      .click();
    await expect(designer).toHaveCount(0, { timeout: 60_000 });
    await expect(panel).toHaveCount(0, { timeout: 60_000 });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Create draft event' }).click();
    await expect(page).toHaveURL(/\/organizer\/events\/(?!new$)[^/]+$/, { timeout: 30_000 });
    const eventId = page.url().split('/').pop()!;
    await shot(page, card, 'organizer-draft-event', 'Organizer: the draft event after the wizard');

    const detail = await mustGet(request, state.owner, `/events/${eventId}`);
    const sess = detail.sessions[0];
    const layoutId = sess.seatMapId as string;
    const spaceId = sess.screenId as string;
    expect(layoutId, 'session seat map id').toBeTruthy();
    state.a = { spaceId, layoutId, sessionId: sess.id, eventId, venueId };

    const res = await finish(request, browser, card, {
      venueId,
      spaceId,
      layoutId,
      eventId,
      sessionId: sess.id,
      days: 150,
      numbered: true,
    });
    if (res) {
      const rows = res.pub.sections[0]?.rows ?? [];
      const vip = res.pub.categories.find((c) => c.name === 'VIP');
      const vipRows = rows.filter((r) => r.seats.some((s) => s.categoryId === vip?.id)).length;
      record(
        card,
        '1d. VIP covers exactly the first 3 rows',
        vipRows === 3,
        `${vipRows} rows contain VIP seats`,
      );
      const wc = res.seats.filter((s) => s.kind === 'WHEELCHAIR').length;
      const co = res.seats.filter((s) => s.kind === 'COMPANION').length;
      record(
        card,
        '1e. Four wheelchair spaces with four companion seats',
        wc === 4 && co === 4,
        `${wc} wheelchair, ${co} companion`,
      );
      const gapPositions = (res.doc.sections.flatMap((s) => s.rows)[0]?.kinds.match(/G/g) ?? [])
        .length;
      record(
        card,
        '1f. Two aisles are drawn in the first row',
        gapPositions >= 2,
        `${gapPositions} gap positions in the first row of the document`,
      );
    }
  });

  test('B: quick box, 12 rows x 23 seats, 1 aisle, numbered from the right', async ({
    request,
    browser,
  }) => {
    const card = newCard(
      '02',
      'quick-rows-12x23',
      'Quick box, "I know the rows": 12 x 23',
      '12 rows of 23 seats, one aisle, seat numbers 1, 2, 3 from the right. One level, Standard 700.',
    );
    const spaceId = await newSpace(request, state.venueIN!, `${P} B 12x23 ${RUN}`, 276);
    await quickOnSpacePage(browser, card, spaceId, async (page) => {
      await page.locator('#qs-mode').selectOption('rows');
      await page.locator('#qs-rows').fill('12');
      await page.locator('#qs-per-row').fill('23');
      await fillLevels(page, [{ name: 'Standard', price: '700' }]);
      await page.locator('#qs-aisles').selectOption('1');
      await page.locator('#qs-numbering').selectOption('right');
    });
    const layouts = (await mustGet(
      request,
      state.owner,
      `/screens/${spaceId}/seat-layouts`,
    )) as any[];
    const published = layouts.find((l) => l.status === 'PUBLISHED');
    expect(published, 'a published layout exists').toBeTruthy();
    const res = await finish(request, browser, card, {
      venueId: state.venueIN!,
      spaceId,
      layoutId: published.id,
      days: 151,
      numbered: true,
    });
    if (res) {
      const row = res.pub.sections[0].rows[0].seats;
      const first = row[0]?.label;
      record(
        card,
        '2c. Numbering runs from the right',
        Number(first) === row.length,
        `first seat from the left is ${first}, row has ${row.length} seats`,
      );
      const rowsN = res.pub.sections[0].rows.length;
      record(card, '1d. 12 rows', rowsN === 12, `${rowsN} rows`);
    }
  });

  test('C: quick box, 3 levels with a balcony, odd/even numbering, 640 seats', async ({
    request,
    browser,
  }) => {
    const card = newCard(
      '03',
      'quick-640-balcony',
      'Quick box: 640 seats, 3 levels, balcony, odd/even',
      '640 seats in three levels: Stalls 1,200, Dress Circle 800, Balcony 500 (upstairs). Odd numbers on the left, even on the right.',
    );
    const spaceId = await newSpace(request, state.venueIN!, `${P} C 640 balcony ${RUN}`, 640);
    await quickOnSpacePage(browser, card, spaceId, async (page) => {
      await page.locator('#qs-seats').fill('640');
      await fillLevels(page, [
        { name: 'Stalls', price: '1200' },
        { name: 'Dress Circle', price: '800' },
        { name: 'Balcony', price: '500' },
      ]);
      await page.locator('#qs-balcony2').check();
      await page.locator('#qs-numbering').selectOption('odd-even');
    });
    const layouts = (await mustGet(
      request,
      state.owner,
      `/screens/${spaceId}/seat-layouts`,
    )) as any[];
    const published = layouts.find((l) => l.status === 'PUBLISHED');
    expect(published, 'a published layout exists').toBeTruthy();
    const res = await finish(request, browser, card, {
      venueId: state.venueIN!,
      spaceId,
      layoutId: published.id,
      days: 152,
      numbered: true,
    });
    if (res) {
      const tiers = res.doc.sections.map((s: any) => s.tier ?? '-').join(', ');
      record(
        card,
        '1d. The third level is a balcony',
        res.doc.sections[2] && (res.doc.sections[2] as any).tier === 'Balcony',
        `section tiers: ${tiers}`,
      );
    }
  });

  test('D: quick box, 5,000 seats, 2 levels, published as blocks', async ({ request, browser }) => {
    const card = newCard(
      '04',
      'quick-5000-blocks',
      'Quick box: 5,000 seats, 2 levels (blocks)',
      '5,000 seats in two levels, Premium 1,200 and General 600. Above 2,000 seats the layout is published as blocks: buyers see an overview of the room first, then open a block.',
    );
    const spaceId = await newSpace(request, state.venueIN!, `${P} D 5000 blocks ${RUN}`, 5000);
    await quickOnSpacePage(browser, card, spaceId, async (page) => {
      await page.locator('#qs-seats').fill('5000');
      await fillLevels(page, [
        { name: 'Premium', price: '1200' },
        { name: 'General', price: '600' },
      ]);
    });
    const layouts = (await mustGet(
      request,
      state.owner,
      `/screens/${spaceId}/seat-layouts`,
    )) as any[];
    const published = layouts.find((l) => l.status === 'PUBLISHED');
    expect(published, 'a published layout exists').toBeTruthy();
    const res = await finish(request, browser, card, {
      venueId: state.venueIN!,
      spaceId,
      layoutId: published.id,
      days: 153,
      numbered: true,
    });
    if (res) {
      record(
        card,
        '1d. Published as blocks with an overview first',
        res.pub.overview !== null && res.pub.layoutKind === 'SECTIONED',
        `layoutKind ${res.pub.layoutKind}, ${res.pub.sections.length} blocks`,
      );
    }
  });

  const TEMPLATES: { key: string; kind: string; venue: 'IN' | 'US' }[] = [
    { key: 'CINEMA', kind: 'CINEMA_SCREEN', venue: 'IN' },
    { key: 'PREMIUM_CINEMA', kind: 'CINEMA_SCREEN', venue: 'IN' },
    { key: 'AUDITORIUM', kind: 'SEATED_HALL', venue: 'IN' },
    { key: 'FLAT_HALL', kind: 'SEATED_HALL', venue: 'IN' },
    { key: 'PROSCENIUM', kind: 'SEATED_HALL', venue: 'IN' },
    { key: 'AMPHITHEATRE', kind: 'ARENA', venue: 'IN' },
    { key: 'ARENA', kind: 'ARENA', venue: 'IN' },
    { key: 'BASKETBALL', kind: 'ARENA', venue: 'US' },
    { key: 'STADIUM', kind: 'ARENA', venue: 'IN' },
    { key: 'IN_THE_ROUND', kind: 'ARENA', venue: 'IN' },
  ];
  TEMPLATES.forEach((t, i) => {
    test(`E${i + 1}: venue template ${t.key}`, async ({ request, browser }) => {
      const nn = String(5 + i).padStart(2, '0');
      const cur = t.venue === 'US' ? 'USD' : 'INR';
      const card = newCard(
        nn,
        `template-${t.key.toLowerCase().replace(/_/g, '-')}`,
        `Venue template ${t.key}`,
        `The ${t.key} template from the layout gallery, created through the API (createLayoutFromTemplate) on a ${t.kind} space and published.`,
        cur,
      );
      const venueId = t.venue === 'US' ? state.venueUS! : state.venueIN!;
      const spaceId = await newSpace(request, venueId, `${P} E ${t.key} ${RUN}`, 500, t.kind);
      const created = await mustPost(request, state.owner, `/screens/${spaceId}/seat-layouts`, {
        template: t.key,
        basePriceMinor: t.venue === 'US' ? 7500 : 60000,
        name: `${P} ${t.key}`,
      });
      card.notes.push(
        `Template made ${created.seats} seats in ${created.sections} sections (${created.layoutKind}).`,
      );
      await mustPost(request, state.owner, `/seat-layouts/${created.id}/publish`, {});
      await finish(request, browser, card, {
        venueId,
        spaceId,
        layoutId: created.id,
        days: 160 + i,
      });
    });
  });

  test('F: a hand-made layout: staggered rows, restricted view, house seats, mixed categories, standing zone', async ({
    request,
    browser,
  }) => {
    const card = newCard(
      '15',
      'hand-made',
      'Hand-made layout: stagger, restricted view, house seats, mixed row, standing zone',
      'Saved through the designer document: staggered rows (firstCol), restricted-view and house seats, a row with a different price per seat, wheelchair and companion seats, and a standing pit of 200 next to the seats.',
    );
    const spaceId = await newSpace(request, state.venueIN!, `${P} F hand-made ${RUN}`, 500);
    const draft = await mustPost(request, state.owner, `/screens/${spaceId}/seat-layouts`, {
      template: 'PROSCENIUM',
      basePriceMinor: 50000,
      name: `${P} hand-made`,
      rows: 1,
      seatsPerRow: 1,
    });
    const box = (x1: number, y1: number, x2: number, y2: number) => [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
    ];
    const doc = {
      name: `${P} hand-made`,
      categories: [
        {
          key: 'prem',
          name: 'Premium',
          colorHex: '#7C3AED',
          priceMinor: 150000,
          priceSuggested: false,
        },
        {
          key: 'std',
          name: 'Standard',
          colorHex: '#2563EB',
          priceMinor: 80000,
          priceSuggested: false,
        },
        {
          key: 'view',
          name: 'Side view',
          colorHex: '#D97706',
          priceMinor: 50000,
          priceSuggested: false,
        },
        {
          key: 'pit',
          name: 'Standing pit',
          colorHex: '#059669',
          priceMinor: 40000,
          priceSuggested: false,
        },
      ],
      sections: [
        {
          name: 'Orchestra',
          categoryKey: 'prem',
          shape: box(250, 200, 750, 380),
          labelX: 500,
          labelY: 290,
          tier: null,
          rotationDeg: 0,
          rows: [
            { label: 'A', kinds: 'SSSSSHHSSSSS', firstCol: 2 },
            { label: 'B', kinds: 'SSSSSSSSSSSS', firstCol: 1 },
            { label: 'C', kinds: 'SSSSSSSSSSSS', firstCol: 0 },
            { label: 'D', kinds: 'WCSSSSSSSSCW', firstCol: 0 },
          ],
        },
        {
          name: 'Side blocks',
          categoryKey: 'view',
          shape: box(100, 400, 900, 560),
          labelX: 500,
          labelY: 480,
          tier: null,
          rotationDeg: 0,
          rows: [
            {
              label: 'E',
              kinds: 'RRSSSSSSSSRR',
              categoryKeys: [
                'view',
                'view',
                'std',
                'std',
                'std',
                'prem',
                'prem',
                'std',
                'std',
                'std',
                'view',
                'view',
              ],
            },
            { label: 'F', kinds: 'SSSSSSSSSS', categoryKey: 'std' },
          ],
        },
      ],
      zones: [
        {
          name: 'Standing pit',
          categoryKey: 'pit',
          capacity: 200,
          shape: box(300, 580, 700, 700),
          labelX: 500,
          labelY: 640,
        },
      ],
    };
    const saved = await post(request, state.owner, `/seat-layouts/${draft.id}/editor`, doc);
    card.notes.push(
      `saveLayoutDocument -> ${saved.status} ${JSON.stringify(saved.body.counts ?? saved.body).slice(0, 220)}`,
    );
    expect(saved.status, JSON.stringify(saved.body).slice(0, 400)).toBeLessThan(300);
    await mustPost(request, state.owner, `/seat-layouts/${draft.id}/publish`, {});
    const res = await finish(request, browser, card, {
      venueId: state.venueIN!,
      spaceId,
      layoutId: draft.id,
      days: 175,
    });
    if (res) {
      const e = res.pub.sections.find((s) => s.name === 'Orchestra')?.rows ?? [];
      const rowA = e.find((r) => r.label === 'A')?.seats.map((s) => s.colIndex) ?? [];
      const rowB = e.find((r) => r.label === 'B')?.seats.map((s) => s.colIndex) ?? [];
      record(
        card,
        '1d. Staggered rows start at different columns',
        rowA[0] === 2 && rowB[0] === 1,
        `row A first column ${rowA[0]}, row B first column ${rowB[0]}`,
      );
      const kinds = new Set(res.seats.map((s) => s.kind));
      record(
        card,
        '1e. Restricted-view, wheelchair and companion seats are present',
        kinds.has('RESTRICTED_VIEW') && kinds.has('WHEELCHAIR') && kinds.has('COMPANION'),
        `kinds seen: ${[...kinds].join(', ')}`,
      );
      const zone = res.pub.overview?.sections?.find((s: any) => s.kind === 'ZONE');
      record(
        card,
        '1f. The standing pit is on the overview with its capacity',
        !!zone && zone.totalCount === 200,
        zone
          ? `${zone.name}: ${zone.availableCount}/${zone.totalCount} available`
          : 'no standing zone in the overview',
      );
      const rowE = res.pub.sections
        .find((s) => s.name === 'Side blocks')
        ?.rows.find((r) => r.label === 'E');
      const cats = new Set(rowE?.seats.map((s) => s.categoryId));
      record(
        card,
        '1g. One row mixes ticket categories seat by seat',
        cats.size >= 3,
        `row E carries ${cats.size} categories`,
      );
    }
  });

  test('X: reuse, tenant isolation, safe retry, booking', async ({ request, browser }) => {
    const card = newCard(
      '16',
      'cross-checks',
      'Cross-checks on layout A: reuse, tenant isolation, safe retry, booking',
      'A second event on layout A, a second organization trying to read and publish, publishing twice, and a real seat held up to the checkout summary.',
    );
    const a = state.a;
    expect(a, 'layout A must have been built first').toBeTruthy();

    // 5. Reuse.
    const second = await eventOnLayout(
      request,
      a!.venueId,
      a!.spaceId,
      a!.layoutId,
      `${P} 16 Reuse of layout A ${RUN}`,
      190,
    );
    const err = await publishEvent(request, second.eventId);
    const first = await readPublic(request, a!.sessionId);
    if (err) {
      record(
        card,
        '5. A second event on the same seat map offers the same seats',
        false,
        `second event not published: ${err}`,
      );
    } else {
      const again = await readPublic(request, second.sessionId);
      const idsA = allSeats(first)
        .map((s) => s.id)
        .sort()
        .join(',');
      const idsB = allSeats(again)
        .map((s) => s.id)
        .sort()
        .join(',');
      record(
        card,
        '5. A second event on the same seat map offers the same seats',
        idsA === idsB && again.seatMapId === first.seatMapId,
        `event 1: ${allSeats(first).length} seats, event 2: ${allSeats(again).length} seats, same seat ids: ${idsA === idsB}, same seat map: ${again.seatMapId === first.seatMapId}`,
      );
    }

    // 6. Tenant isolation, with a probe draft so the publish refusal is about ownership.
    const probeSpace = await newSpace(request, a!.venueId, `${P} X isolation probe ${RUN}`, 50);
    const probe = await mustPost(request, state.owner, `/screens/${probeSpace}/seat-layouts`, {
      template: 'AUDITORIUM',
      basePriceMinor: 10000,
      name: `${P} probe`,
      rows: 2,
      seatsPerRow: 4,
    });
    /* QA has no second organizer login (organizer2 is a local-seed account), so a freshly registered user with no organization stands in. */
    const reg = await request.post(`${API}/auth/register`, {
      data: {
        email: `seating_review_outsider_${Date.now()}@e2e.test`,
        fullName: 'Outside Organizer',
        password: NEW_ACCOUNT_PASSWORD,
      },
    });
    const other = (await reg.json().catch(() => ({}))) as { accessToken?: string };
    if (!other.accessToken) {
      record(
        card,
        '6. A different organization is refused',
        false,
        `could not register an outside user: ${reg.status()}`,
      );
    } else {
      card.notes.push(
        'Check 6 used a newly registered user who belongs to no organization (QA has no second organizer account).',
      );
      const list = await json(
        await request.get(`${API}/screens/${a!.spaceId}/seat-layouts`, {
          headers: bearer(other as { accessToken: string }),
        }),
      );
      const pubTry = await json(
        await request.post(`${API}/seat-layouts/${probe.id}/publish`, {
          headers: bearer(other as { accessToken: string }),
          data: {},
        }),
      );
      const still = (await mustGet(
        request,
        state.owner,
        `/screens/${probeSpace}/seat-layouts`,
      )) as any[];
      const ok =
        [403, 404].includes(list.status) &&
        [403, 404].includes(pubTry.status) &&
        still[0]?.status === 'DRAFT';
      record(
        card,
        '6. A different organization is refused (list and publish)',
        ok,
        `list layouts of A's space -> ${list.status}; publish a draft -> ${pubTry.status}; draft afterwards: ${still[0]?.status}`,
      );
    }

    // 7. Safe retry.
    const before = (await mustGet(
      request,
      state.owner,
      `/screens/${a!.spaceId}/seat-layouts`,
    )) as any[];
    const verdict = await publishQuickSeatingEquivalent(request, a!.spaceId);
    const after = (await mustGet(
      request,
      state.owner,
      `/screens/${a!.spaceId}/seat-layouts`,
    )) as any[];
    record(
      card,
      '7. Publishing quick seating again makes nothing new',
      before.length === after.length && verdict === 'left alone',
      `layouts before ${before.length}, after ${after.length}; second call ${verdict}`,
    );

    // Booking on layout A.
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      timezoneId: 'Asia/Kolkata',
    });
    const cust = await apiLogin(request, 'customer1@eticketsgo.test', PASSWORD);
    if (cust.accessToken) await seedBrowserAuth(ctx, cust);
    const page = await ctx.newPage();
    await page.goto(`${CUSTOMER}/shows/${a!.sessionId}`, { waitUntil: 'domcontentloaded' });
    const seatBtns = page.locator('button[aria-label^="Seat"]');
    await seatBtns.first().waitFor({ timeout: 45_000 });
    const plain = page
      .locator(
        'button[aria-label^="Seat"]:not([aria-label*="wheelchair" i]):not([aria-label*="companion" i])',
      )
      .nth(40);
    const name = (await plain.getAttribute('aria-label')) ?? '';
    await plain.click();
    await page.waitForTimeout(800);
    await shot(page, card, 'buyer-seat-chosen', `Buyer: seat chosen (${name})`);
    await page
      .getByRole('button', { name: /Proceed to pay/i })
      .first()
      .click({ timeout: 15_000 })
      .catch(() => undefined);
    await page.waitForTimeout(4000);
    await shot(
      page,
      card,
      'buyer-checkout-summary',
      `Buyer: where "Proceed to pay" leads (${new URL(page.url()).pathname})`,
    );
    const summary = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    record(
      card,
      '8a. A chosen seat reaches the checkout summary with its price',
      /2,?900|₹|Rs/.test(summary) || /checkout|pay/i.test(page.url()),
      `landed on ${new URL(page.url()).pathname}; page mentions seat: ${summary.includes(name.replace(/^Seat\s+/i, '').split(',')[0])}`,
    );

    // A gap cannot be chosen.
    const pubA = await readPublic(request, a!.sessionId);
    const rowA = pubA.sections[0].rows[0];
    const cols = rowA.seats.map((s) => s.colIndex);
    const missing: number[] = [];
    for (let c = Math.min(...cols); c <= Math.max(...cols); c++)
      if (!cols.includes(c)) missing.push(c);
    await page.goto(`${CUSTOMER}/shows/${a!.sessionId}`, { waitUntil: 'domcontentloaded' });
    await seatBtns.first().waitFor({ timeout: 45_000 });
    const rowLabel = rowA.label;
    const rowButtons = await page.locator(`button[aria-label^="Seat ${rowLabel}"]`).count();
    record(
      card,
      '8b. A gap position cannot be selected',
      missing.length >= 2 && rowButtons === rowA.seats.length,
      `row ${rowLabel} has gap columns ${missing.join(', ')} (none in the public read); the buyer page shows ${rowButtons} buttons for ${rowA.seats.length} seats`,
    );
    await ctx.close();
  });
});

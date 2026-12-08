import { test, expect, type Page } from '@playwright/test';
import { QA_VALIDATE, QA_SKIP_REASON } from './qa-target';

// Deployment-facing: skipped unless asked for. See qa-target.ts for why.
test.skip(!QA_VALIDATE, QA_SKIP_REASON);

/**
 * What a chosen city does to Browse and Movies, on QA.
 *
 * The cities are chosen from QA's catalogue as it stands (2026-10-14): Hyderabad has events
 * but no film that can be booked (its cinemas are closed by the Telangana pricing rule), and
 * Montreal has nothing on sale at all - the picker's search still finds it. (Pune was the
 * empty city until 2026-12: an online event is listed in every city of its own country, so
 * one Indian online event filled every Indian city. Montreal's country, Canada, has no
 * online event on QA.) Before this fix the
 * page said "no movies match your search" and left the customer to work out that a filter
 * they set a fortnight ago in the header was the reason. If QA's catalogue changes, re-pick
 * the cities from /public/location/cities and /public/movies?city=.
 */
const CUSTOMER = 'https://customer-web-qa.up.railway.app';

const open = (page: Page, url: string) => page.goto(url, { waitUntil: 'networkidle' });
const cityChip = (page: Page) => page.getByRole('button', { name: /^Location:/ });

/*
  Typed, not picked off a list.

  This used to click the city straight out of the panel, because the panel listed every
  city the platform sells in. It is a search now — it opens on a handful of cities near
  you, and everything else is found by typing — so a test that only clicks would pass or
  fail depending on whether the city it wants happens to be in the shortlist for whatever
  locale the browser reported.
*/
async function chooseCity(page: Page, city: RegExp, term: string) {
  await cityChip(page).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Search for a city').fill(term);
  await dialog.getByRole('option', { name: city }).click();
  await expect(dialog).toHaveCount(0);
}

test.describe('QA: a city that empties a page says so', () => {
  test('Movies names the city and offers the way out', async ({ page }) => {
    await open(page, `${CUSTOMER}/movies`);
    // Hyderabad has events and no film that can be booked.
    await chooseCity(page, /^Hyderabad/, 'hyderabad');

    await expect(page.getByText(/No films available in Hyderabad yet/)).toBeVisible({
      timeout: 30_000,
    });
    // The way on is cities with films and the search. The selected city is never silently
    // widened, and since 2026-10-19 no "Elsewhere: <country>" rail follows (owner).
    await expect(page.getByText(/Elsewhere: /)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Location: Hyderabad/ })).toBeVisible();
  });

  test('Browse names the city and offers the way out', async ({ page }) => {
    await open(page, `${CUSTOMER}/events`);
    // Montreal has nothing on sale; the picker still finds it, and choosing it must be honest.
    // Not Montreal-Nord, which the search also finds.
    await chooseCity(page, /^Montr[eé]al(?!-)/, 'montreal');

    await expect(page.getByText(/No events available in Montr[eé]al yet/)).toBeVisible({
      timeout: 30_000,
    });
    // The selected city stays, and nothing from the rest of the country or the world follows
    // (the "More in" and "Elsewhere" groups were removed by the owner on 2026-10-19).
    await expect(page.getByRole('button', { name: /^Location: Montr[eé]al/ })).toBeVisible();
    await expect(page.getByText(/More in |Elsewhere: /)).toHaveCount(0);
  });

  test('a search term makes the message about the search, not the city', async ({ page }) => {
    /*
      The guard on the guard.

      With something typed in the box, the customer already knows why the page is empty and
      a city message would be a red herring. So the city wording only appears when the city
      is the ONLY thing narrowing the results.
    */
    await open(page, `${CUSTOMER}/events`);
    await chooseCity(page, /^Bengaluru/, 'bengaluru');
    await page
      .getByLabel(/Search/i)
      .first()
      .fill('zzzz-no-such-event');
    await page.getByRole('button', { name: /^Search$/ }).click();

    await expect(page.getByText(/No events match your search/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/No events available in Bengaluru yet/)).toHaveCount(0);
  });

  /*
    Pinned to en-IN because the films on QA are in India, and this test is about the
    catalogue having no dead ends — not about location scoping, which the discovery suite
    covers. Under the default US locale the shelf is correctly empty, and asserting on it
    would be asserting the wrong thing.
  */
  test.describe(() => {
    test.use({ locale: 'en-IN' });

    test('every film on the shelf can actually be booked', async ({ page, request }) => {
      /*
      The catalogue used to list films whose run had finished and films whose events were
      still drafts — four of seven on QA. A customer taps a poster and lands on a page with
      no showtimes.
    */
      const movies = await (
        await request.get('https://api-qa-f580.up.railway.app/api/public/movies')
      ).json();
      const list = Array.isArray(movies) ? movies : movies.data;
      expect(list.length, 'QA should still have films on sale').toBeGreaterThan(0);

      const deadEnds: string[] = [];
      for (const m of list) {
        const shows = await (
          await request.get(`https://api-qa-f580.up.railway.app/api/public/movies/${m.slug}/shows`)
        ).json();
        if ((shows.shows ?? []).length === 0) deadEnds.push(m.slug);
      }
      expect(deadEnds).toEqual([]);

      // And the catalogue page renders them.
      await open(page, `${CUSTOMER}/movies`);
      await expect(page.locator('a[href^="/movies/"]').first()).toBeVisible({ timeout: 30_000 });
    });
  });
});

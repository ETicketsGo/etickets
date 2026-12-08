'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CalendarRange, Check, X, Plus } from 'lucide-react';
import { api, Button, Dialog, Input, Select, errorMessage, useToast } from '@eticketsgo/web-kit';
import {
  currencySign,
  limitHint,
  minorToField,
  parseRunPrices,
  runPriceRows,
  type RunPriceDraft,
} from '@/components/cinema/run-pricing';

/**
 * Scheduling a run — a week of a film in one pass instead of twenty-eight forms.
 *
 * ── THE PROBLEM THIS EXISTS FOR ────────────────────────────────────────────────────
 * A film opens on Friday and plays for a week, four times a day. That is twenty-eight
 * showtimes, and the console only offered "Schedule show", once, with a date and a time.
 * An organizer reported it exactly that way: hard to create 7×4 shows one at a time. The
 * API has had `shows/bulk` all along — a date range, a list of daily times, and a dry run.
 * Only the screen was missing.
 *
 * ── WHY THE PREVIEW IS NOT OPTIONAL ────────────────────────────────────────────────
 * Twenty-eight shows is twenty-eight chances to collide with something already on that
 * screen, and a batch that half-succeeds is worse than one that refuses: the operator has
 * to work out which half. So this ALWAYS dry-runs first. The organizer sees every decision
 * — what would be created, what conflicts and with how little room — and only then commits.
 * The button says how many it will create, because "Schedule" over a list with four
 * conflicts in it is a promise the batch cannot keep.
 */

/** Times an organizer is likely to want, offered as one tap each. */
const COMMON_TIMES = ['10:00', '11:30', '13:00', '14:30', '16:00', '18:00', '19:30', '21:30'];

/** Monday-first, because a cinema week is planned that way. */
const DAYS = [
  { key: 1, short: 'Mon' },
  { key: 2, short: 'Tue' },
  { key: 3, short: 'Wed' },
  { key: 4, short: 'Thu' },
  { key: 5, short: 'Fri' },
  { key: 6, short: 'Sat' },
  { key: 0, short: 'Sun' },
];

/** Local calendar date as YYYY-MM-DD, with no UTC round trip to shift the day. */
function todayLocal(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

/** Every date in an inclusive range, filtered to the chosen weekdays. */
function datesInRange(from: string, to: string, weekdays: Set<number>): string[] {
  const out: string[] = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const cursor = new Date(fy, fm - 1, fd);
  const end = new Date(ty, tm - 1, td);
  // Capped at the API's own limit, so an accidental year-long range is refused here with
  // something readable rather than by a validation error after the fact.
  while (cursor <= end && out.length < 62) {
    if (weekdays.has(cursor.getDay())) {
      out.push(
        [
          cursor.getFullYear(),
          String(cursor.getMonth() + 1).padStart(2, '0'),
          String(cursor.getDate()).padStart(2, '0'),
        ].join('-'),
      );
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

/** What the server said about one proposed showtime it would not create. */
interface Rejected {
  startsAt: string;
  endsAt: string;
  reason: string;
  gapMinutes?: number;
}

/**
 * Plain English for a machine reason. An operator should not have to decode an enum.
 *
 * `gapMinutes` is NEGATIVE when the two windows genuinely overlap, which is documented and
 * correct — but rendering it literally produced "only -116 min between them", a sentence
 * that means nothing to somebody trying to fix a schedule.
 */
export function explain(r: Rejected, turnaroundMinutes?: number): string {
  const gap = r.gapMinutes;
  // Why "too close" is a refusal: the room has to empty and be cleaned between shows.
  const why =
    turnaroundMinutes !== undefined
      ? `, and the screen needs ${turnaroundMinutes} min between shows to empty and clean`
      : '';
  const clash =
    gap === undefined
      ? 'Clashes with a show already on this screen'
      : gap < 0
        ? `Overlaps a show already on this screen by ${Math.abs(gap)} min`
        : `Too close to a show already on this screen: ${gap} min between them${why}`;
  switch (r.reason) {
    case 'OVERLAPS_EXISTING_SHOW':
      return clash;
    case 'OVERLAPS_PROPOSED_SHOW':
      return 'Clashes with another showtime in this batch';
    case 'DUPLICATE_IN_REQUEST':
      return 'The same time twice in this batch';
    case 'IN_THE_PAST':
      return 'Already in the past';
    case 'ENDS_BEFORE_IT_STARTS':
      return 'Ends before it starts';
    default:
      return r.reason;
  }
}

export interface ScheduleRunDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * The film being scheduled, from its own page. Null on the cinema schedule, where the
   * operator picks the film here from `films`.
   */
  movieId: string | null;
  /** Films to choose from when `movieId` is null. */
  films?: { id: string; title: string; status?: string }[];
  cinemas: { id: string; name: string }[];
  /**
   * On a cinema's own schedule the cinema is not a question: it is fixed and named. The same
   * dialog serves both places, so a run is planned the same way wherever it starts - the
   * cinema schedule used to have its own, different form (times typed into a text box).
   */
  lockedCinemaId?: string;
  /** The screen to start on, e.g. the one the schedule is filtered to. */
  defaultScreenId?: string;
  /** The first day to offer, as YYYY-MM-DD (the cinema's local date). Tomorrow by default. */
  defaultFrom?: string;
  /** Refresh the shows table once something has actually been written. */
  onScheduled: () => void;
  /** What the button that opened it said. "Schedule a run" by default. */
  title?: string;
}

export function ScheduleRunDialog({
  open,
  onClose,
  movieId,
  films,
  cinemas,
  lockedCinemaId,
  defaultScreenId,
  defaultFrom,
  onScheduled,
  title = 'Schedule a run',
}: ScheduleRunDialogProps) {
  const toast = useToast();
  const [chosenFilm, setChosenFilm] = useState('');
  const filmId = movieId ?? chosenFilm;
  /*
    Its own cinema and screen, rather than borrowing the single-show dialog's.

    That state only fills in once somebody has opened the other dialog and chosen there, so
    reusing it would make "Schedule a run" work or not depending on what the organizer had
    clicked earlier — which is the sort of thing that reads as a bug even when it is
    explainable.
  */
  const [chosenCinema, setChosenCinema] = useState('');
  const [chosenScreen, setChosenScreen] = useState<string | null>(null);

  /*
    Defaulted by falling back, not by initialising state.

    `useState(cinemas[0]?.id)` captures whatever the list held on the FIRST render — and the
    cinemas are still loading then, so it captured an empty string and never revisited it.
    The screen dropdown then said "this cinema has no screens" about a cinema with six,
    because no cinema had been chosen at all.
  */
  const cinemaId = lockedCinemaId ?? (chosenCinema || cinemas[0]?.id || '');

  const screensQ = useQuery({
    queryKey: ['cinema', cinemaId, 'screens'],
    queryFn: () => api.cinemas.screens(cinemaId),
    enabled: open && !!cinemaId,
  });
  const screens = screensQ.data ?? [];
  // The schedule's screen filter, until the operator picks one here.
  const screenId =
    chosenScreen ??
    (defaultScreenId && screens.some((sc) => sc.id === defaultScreenId) ? defaultScreenId : '');
  const setScreenId = (v: string) => setChosenScreen(v);
  const [from, setFrom] = useState(() => defaultFrom ?? todayLocal(1));
  const [to, setTo] = useState(() => defaultFrom ?? todayLocal(7));
  const [weekdays, setWeekdays] = useState<Set<number>>(new Set([0, 1, 2, 3, 4, 5, 6]));
  const [times, setTimes] = useState<string[]>(['14:30', '18:00', '21:30']);
  const [custom, setCustom] = useState('');
  const [padMinutes, setPadMinutes] = useState('20');
  const [error, setError] = useState<string | null>(null);

  const dates = useMemo(() => datesInRange(from, to, weekdays), [from, to, weekdays]);
  const planned = dates.length * times.length;

  /*
    The screen's seat categories and, where a pricing order applies, each one's legal limit.
    Prices start at the layout's house prices, so a run nobody re-prices is what it always was.
  */
  const mapQ = useQuery({
    queryKey: ['seatmap', screenId],
    queryFn: () => api.shows.getSeatMap(screenId),
    enabled: open && !!screenId,
  });
  const classesQ = useQuery({
    queryKey: ['cinema-seat-classes', cinemaId],
    queryFn: () => api.cinemas.seatClasses(cinemaId),
    enabled: open && !!cinemaId,
    retry: false,
  });
  const priceRows = useMemo(
    () => runPriceRows(mapQ.data, classesQ.data),
    [mapQ.data, classesQ.data],
  );
  const [prices, setPrices] = useState<RunPriceDraft>({});
  const parsedPrices = parseRunPrices(priceRows, prices);
  const priceProblem = (id: string) =>
    parsedPrices.problems.find((p) => p.seatCategoryId === id)?.message;

  /*
    The preview and the commit are the SAME call, differing only in `dryRun`.

    Any other arrangement lets the two drift — a preview computed by the client would be a
    second opinion about conflicts, and the moment it disagreed with the server the operator
    would trust the wrong one.
  */
  const run = useMutation({
    mutationFn: (dryRun: boolean) =>
      api.shows.bulkSchedule(filmId, {
        screenId,
        dates,
        times,
        padMinutes: Number(padMinutes) || 0,
        // Every category's price, as shown: the run is created at exactly what was previewed.
        pricing: parsedPrices.pricing,
        dryRun,
      }),
    onError: (e) => setError(errorMessage(e)),
  });

  const preview = run.data;
  // A preview describes the settings it was run against; changing anything invalidates it.
  const previewIsStale = run.variables === false;

  const toggleTime = (t: string) =>
    setTimes((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t].sort()));

  const addCustom = () => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(custom)) return;
    setTimes((prev) => (prev.includes(custom) ? prev : [...prev, custom].sort()));
    setCustom('');
  };

  const reset = () => {
    run.reset();
    setError(null);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="lg"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={run.isPending}>
            Cancel
          </Button>
          {!preview || previewIsStale ? (
            <Button
              loading={run.isPending}
              disabled={planned === 0 || !screenId || !filmId || parsedPrices.problems.length > 0}
              onClick={() => {
                setError(null);
                run.mutate(true);
              }}
            >
              Preview {planned} show{planned === 1 ? '' : 's'}
            </Button>
          ) : (
            <Button
              loading={run.isPending}
              disabled={preview.creatable.length === 0}
              onClick={() =>
                run.mutate(false, {
                  onSuccess: (r) => {
                    toast.push(
                      `Created ${r.created.length} show${r.created.length === 1 ? '' : 's'}.`,
                      'success',
                    );
                    onScheduled();
                    onClose();
                  },
                })
              }
            >
              {/*
                The count is on the button because a batch with conflicts in it creates
                FEWER than were planned, and "Schedule" over such a list is a promise it
                cannot keep.
              */}
              Create {preview.creatable.length} show{preview.creatable.length === 1 ? '' : 's'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-5">
        {/*
          The answer sits ABOVE the question.

          It used to be the last thing in a scrolling panel, so clicking Preview on a week
          that entirely clashes left "Create 0 shows" disabled at the bottom of the dialog
          with the reason out of sight below the fold. The operator is told what happened
          where they are already looking.
        */}
        {preview && !previewIsStale ? (
          <div className="space-y-2">
            <p className="text-brand-ui font-medium">
              {/*
                Both numbers, always. A preview that only reports successes lets an
                operator hit Create believing the batch is whole.
              */}
              {preview.creatable.length} will be created
              {preview.rejected.length > 0 ? `, ${preview.rejected.length} cannot` : ''}
              <span className="ml-2 font-normal text-text-muted">
                times shown in {preview.timezone}
              </span>
            </p>

            {preview.rejected.length > 0 ? (
              <ul className="max-h-48 space-y-1 overflow-auto rounded-md border border-border p-2">
                {preview.rejected.map((r, i) => (
                  <li key={i} className="flex items-start gap-2 text-brand-meta">
                    <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-error" />
                    <span>
                      {/*
                        In the VENUE's zone, which the response tells us, not the reader's.

                        A browser in London formatting an Indian 14:30 show renders 09:00,
                        and an operator reading a conflict list of times that are not the
                        times they typed has no way to act on it. This product has shipped
                        that mistake before.
                      */}
                      <span className="tabular-nums">
                        {new Date(r.startsAt).toLocaleString(undefined, {
                          day: 'numeric',
                          month: 'short',
                          hour: 'numeric',
                          minute: '2-digit',
                          timeZone: preview.timezone,
                        })}
                      </span>
                      <span className="text-text-muted">
                        {' '}
                        - {explain(r, preview.turnaroundMinutes)}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="flex items-center gap-2 text-brand-meta text-status-success">
                <Check className="h-3.5 w-3.5" />
                Every showtime fits on this screen.
              </p>
            )}
          </div>
        ) : null}

        {movieId === null ? (
          <div>
            <label htmlFor="run-film" className="mb-1 block text-brand-ui font-medium">
              Film
            </label>
            <Select
              id="run-film"
              value={chosenFilm}
              onChange={(e) => {
                setChosenFilm(e.target.value);
                reset();
              }}
            >
              <option value="">Choose a film</option>
              {(films ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                  {m.status === 'DRAFT' ? ' (draft - publish it to sell)' : ''}
                </option>
              ))}
            </Select>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {lockedCinemaId ? null : (
            <div>
              <label htmlFor="run-cinema" className="mb-1 block text-brand-ui font-medium">
                Cinema
              </label>
              <Select
                id="run-cinema"
                value={cinemaId}
                onChange={(e) => {
                  setChosenCinema(e.target.value);
                  setScreenId('');
                  setPrices({});
                  reset();
                }}
              >
                {cinemas.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div>
            <label htmlFor="run-screen" className="mb-1 block text-brand-ui font-medium">
              Screen
            </label>
            <Select
              id="run-screen"
              value={screenId}
              disabled={screensQ.isLoading || screens.length === 0}
              onChange={(e) => {
                setScreenId(e.target.value);
                setPrices({});
                reset();
              }}
            >
              <option value="">
                {screensQ.isLoading
                  ? 'Loading…'
                  : screens.length === 0
                    ? 'This cinema has no screens'
                    : 'Pick a screen'}
              </option>
              {/*
                A screen out of service is offered but not selectable, and says why - better
                than hiding it, which leaves an operator wondering where Screen 2 went.
              */}
              {screens.map((s) => (
                <option
                  key={s.id}
                  value={s.id}
                  disabled={Boolean(s.status && s.status !== 'ACTIVE')}
                >
                  {s.name}
                  {s.status && s.status !== 'ACTIVE'
                    ? ` - ${s.status === 'MAINTENANCE' ? 'maintenance' : 'out of use'}`
                    : s.hasSeatMap === false
                      ? ' - no seat layout yet'
                      : ''}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="run-pad" className="mb-1 block text-brand-ui font-medium">
              Trailers &amp; turnaround (min)
            </label>
            <Input
              id="run-pad"
              type="number"
              min="0"
              max="120"
              value={padMinutes}
              onChange={(e) => {
                setPadMinutes(e.target.value);
                reset();
              }}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="run-from" className="mb-1 block text-brand-ui font-medium">
              First day
            </label>
            <Input
              id="run-from"
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                reset();
              }}
            />
          </div>
          <div>
            <label htmlFor="run-to" className="mb-1 block text-brand-ui font-medium">
              Last day
            </label>
            <Input
              id="run-to"
              type="date"
              value={to}
              min={from}
              onChange={(e) => {
                setTo(e.target.value);
                reset();
              }}
            />
          </div>
        </div>

        <div>
          <p className="mb-1.5 text-brand-ui font-medium">Days</p>
          <div className="flex flex-wrap gap-1.5">
            {DAYS.map((d) => {
              const on = weekdays.has(d.key);
              return (
                <button
                  key={d.key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    setWeekdays((prev) => {
                      const next = new Set(prev);
                      if (next.has(d.key)) next.delete(d.key);
                      else next.add(d.key);
                      return next;
                    });
                    reset();
                  }}
                  className={`rounded-md border px-2.5 py-1 text-brand-meta transition-colors ${
                    on
                      ? 'border-action-primary bg-action-primary text-action-primary-foreground'
                      : 'border-border text-text-secondary hover:bg-background-subtle'
                  }`}
                >
                  {d.short}
                </button>
              );
            })}
          </div>
          {/*
            A run that skips Mondays is an ordinary thing — a screen goes dark for
            maintenance, or a film only plays weekends. Expressing it as "the whole week
            minus Monday" is what an operator means; making them list twenty-four dates is
            not.
          */}
          <p className="mt-1 text-brand-meta text-text-muted">
            {dates.length} day{dates.length === 1 ? '' : 's'} in this range
          </p>
        </div>

        <div>
          <p className="mb-1.5 text-brand-ui font-medium">Times, every day</p>
          <div className="flex flex-wrap gap-1.5">
            {[...new Set([...COMMON_TIMES, ...times])].sort().map((t) => {
              const on = times.includes(t);
              return (
                <button
                  key={t}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    toggleTime(t);
                    reset();
                  }}
                  className={`rounded-md border px-2.5 py-1 text-brand-meta tabular-nums transition-colors ${
                    on
                      ? 'border-action-primary bg-action-primary text-action-primary-foreground'
                      : 'border-border text-text-secondary hover:bg-background-subtle'
                  }`}
                >
                  {t}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex gap-2">
            <Input
              id="run-custom"
              aria-label="Another time"
              placeholder="e.g. 07:45"
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addCustom();
                  reset();
                }
              }}
              className="w-32"
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                addCustom();
                reset();
              }}
            >
              <Plus className="mr-1 h-3.5 w-3.5" /> Add
            </Button>
          </div>
        </div>

        <div className="rounded-md border border-border bg-background-subtle p-3 text-brand-ui">
          <p className="flex items-center gap-2 font-medium text-text-primary">
            <CalendarRange className="h-4 w-4 text-text-muted" />
            {dates.length} day{dates.length === 1 ? '' : 's'} × {times.length} time
            {times.length === 1 ? '' : 's'} = {planned} show{planned === 1 ? '' : 's'}
          </p>
          {planned > 62 * 24 ? (
            <p className="mt-1 text-brand-meta text-status-error">
              That is more than one batch can create. Narrow the range.
            </p>
          ) : null}
        </div>

        {screenId && priceRows.length > 0 ? (
          <fieldset className="space-y-3 rounded-md border border-border p-3">
            <legend className="px-1 text-brand-ui font-medium">
              Prices for every show in this run
            </legend>
            {priceRows.map((row) => {
              const fieldId = `run-price-${row.seatCategoryId}`;
              const problem = priceProblem(row.seatCategoryId);
              const hint = limitHint(row);
              return (
                <div key={row.seatCategoryId}>
                  <Input
                    id={fieldId}
                    label={`${row.name} (${currencySign(row.currency)})`}
                    inputMode="decimal"
                    value={prices[row.seatCategoryId] ?? minorToField(row.houseMinor)}
                    onChange={(e) => {
                      setPrices((p) => ({ ...p, [row.seatCategoryId]: e.target.value }));
                      reset();
                    }}
                    error={problem}
                    hint={hint ?? undefined}
                  />
                </div>
              );
            })}
            <p className="text-brand-meta text-text-muted">
              Starts at the layout&apos;s house prices. Change any of them for this run only.
            </p>
          </fieldset>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-md bg-status-error/10 p-3 text-brand-ui">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

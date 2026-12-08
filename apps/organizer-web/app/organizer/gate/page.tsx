'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  ScanLine,
  TriangleAlert,
  XCircle,
  RotateCcw,
  WifiOff,
  Camera,
  CircleHelp,
} from 'lucide-react';
import { useOrg } from '@/components/org-context';
import { AdmitByEye } from '@/components/admit-by-eye';
import { api, Button, Card, PageHeader, errorMessage, recordedAt } from '@eticketsgo/web-kit';
import { classifyGateFailure, classifyGateInput, isScanTerminator } from '@/lib/gate-scan';
import { useCameraQrScan } from '@/lib/use-camera-qr-scan';

/**
 * The gate. One job, one screen.
 *
 * ── WHY THIS EXISTS SEPARATELY FROM THE CHECK-IN TAB ───────────────────────────────
 * The scanner lived at `/organizer/events/[id]/checkin` - a tab inside the event editor,
 * inside a console with eighteen sections. To reach it a temporary worker signed in, met
 * Finance, Payouts, Receipts and Settings, opened Events, found the right event among
 * however many an organizer runs, and opened a tab. At a door, with a queue.
 *
 * The offline engine underneath is the strongest thing this platform has: signed per-device
 * lists, queued scans, no signing key on the device, a rejected scan that can never become an
 * admission. None of that is changed here. What changes is that the person using it gets a
 * screen built for standing up.
 *
 * ── WHAT IT DELIBERATELY DOES NOT HAVE ─────────────────────────────────────────────
 * No revenue, no attendance percentage, no event editing, no settings. A number somebody
 * cannot act on is a number that gets read aloud to the wrong person.
 */

/** The five answers a scan can give, as a person at a door needs to read them. */
const OUTCOME = {
  SUCCESS: {
    tone: 'ok' as const,
    icon: CheckCircle2,
    title: 'Let them in',
    hint: 'Ticket accepted.',
  },
  DUPLICATE: {
    tone: 'warn' as const,
    icon: RotateCcw,
    title: 'Already used',
    hint: 'This ticket has been scanned before. Call a supervisor.',
  },
  WRONG_SESSION: {
    tone: 'warn' as const,
    icon: TriangleAlert,
    title: 'Wrong show',
    hint: 'This ticket is for a different show. Check the date and time.',
  },
  CANCELLED: {
    tone: 'bad' as const,
    icon: XCircle,
    title: 'Cancelled',
    hint: 'This booking was cancelled or refunded. Do not let them in.',
  },
  INVALID: {
    tone: 'bad' as const,
    icon: XCircle,
    title: 'Not valid',
    hint: 'We do not recognise this ticket. Find them under Admit by eye, or call a supervisor.',
  },
  /*
    The two answers that are NOT about the ticket. They used to show "Not valid", which tells
    the door to turn away somebody whose ticket was never checked.
  */
  NO_CONNECTION: {
    tone: 'warn' as const,
    icon: WifiOff,
    title: 'Not checked: no connection',
    hint: 'This ticket was NOT checked. Do not turn them away for this. Try again when the signal returns.',
  },
  NOT_CHECKED: {
    tone: 'warn' as const,
    icon: CircleHelp,
    title: 'Not checked',
    hint: 'This ticket was NOT checked. Try again. If it happens again, call a supervisor.',
  },
  /* A ticket number or booking reference typed by hand: looked up below, not scanned. */
  LOOKUP: {
    tone: 'warn' as const,
    icon: CircleHelp,
    title: 'Ticket number: check it by eye',
    hint: 'A printed number is not a QR code. It is shown under Admit by eye below: check the ticket, then press Admit.',
  },
};

type GateResult = keyof typeof OUTCOME;

/**
 * Where a listed show stands, so "listed" is never read as "doors are open". A show is listed
 * from 24 hours before it starts; the platform does not hold scanning back by the clock, so
 * when to start admitting people is the door's decision, as it always was.
 */
function PhasePill({
  phase,
  startsAt,
}: {
  phase?: 'UPCOMING' | 'ON_NOW' | 'ENDED';
  startsAt: string;
}) {
  if (!phase) return null;
  const hours = Math.max(0, (new Date(startsAt).getTime() - Date.now()) / 3_600_000);
  const words =
    phase === 'ON_NOW'
      ? 'On now'
      : phase === 'ENDED'
        ? 'Ended'
        : hours < 1
          ? 'Starts within the hour'
          : `Starts in ${Math.round(hours)} h`;
  const tone =
    phase === 'ON_NOW'
      ? 'border-status-success/40 bg-tint-success text-status-success'
      : phase === 'ENDED'
        ? 'border-border bg-background-subtle text-text-muted'
        : 'border-action-primary/40 bg-tint-primary text-action-primary';
  return (
    <span
      className={`shrink-0 rounded-full border px-2.5 py-0.5 text-brand-meta font-semibold ${tone}`}
    >
      {words}
    </span>
  );
}

const TONE_CLASS = {
  ok: 'border-status-success/40 bg-tint-success text-status-success',
  warn: 'border-status-warning/40 bg-tint-warning text-status-warning',
  bad: 'border-status-error/40 bg-tint-error text-status-error',
};

export default function GatePage() {
  const { activeOrg } = useOrg();
  const orgId = activeOrg?.id;

  const [sessionId, setSessionId] = useState('');
  const [token, setToken] = useState('');
  const [outcome, setOutcome] = useState<{
    result: GateResult;
    seat?: string;
    detail?: string;
  } | null>(null);
  const [lookup, setLookup] = useState<string | undefined>(undefined);
  const [recent, setRecent] = useState<{ at: string; result: GateResult; label: string }[]>([]);
  const [online, setOnline] = useState(true);

  /*
    Whether the device can reach us at all, shown permanently rather than on failure.

    Gate staff need to know they are offline BEFORE a scan behaves differently, not after.
    The offline engine keeps working either way; this is about the person not being surprised.
  */
  useEffect(() => {
    const set = () => setOnline(navigator.onLine);
    set();
    window.addEventListener('online', set);
    window.addEventListener('offline', set);
    return () => {
      window.removeEventListener('online', set);
      window.removeEventListener('offline', set);
    };
  }, []);

  type GateSession = Awaited<ReturnType<typeof api.checkins.gateSessions>>[number];

  const sessions = useQuery({
    queryKey: ['gate', 'sessions', orgId],
    queryFn: () => api.checkins.gateSessions(orgId as string),
    enabled: Boolean(orgId),
  });

  const inputRef = useRef<HTMLInputElement>(null);

  const remember = (result: GateResult, label: string) =>
    setRecent((r) => [{ at: new Date().toISOString(), result, label }, ...r].slice(0, 8));

  /*
    The value travels with the call. The field is emptied the moment a code is submitted, so a
    hardware scanner's next code starts in an empty box instead of being glued onto the last.
  */
  const scan = useMutation({
    /*
      'always', not the default 'online'. With the default, a scan made while the browser is
      offline is PAUSED: the screen sits on "Checking..." and the scan is sent when the signal
      returns, admitting a ticket minutes after the door had to decide without an answer.
      Here it fails at once and reads "Not checked: no connection".
    */
    networkMode: 'always',
    mutationFn: (value: string) =>
      api.checkins.scan({
        token: value,
        expectedSessionId: sessionId,
        deviceInfo: 'Organizer web (door)',
      }),
    onSuccess: (res) => {
      const result = res.result as GateResult;
      setOutcome({ result, seat: res.ticket?.seatLabel ?? undefined });
      remember(result, res.ticket?.serial ?? res.result.replaceAll('_', ' '));
      inputRef.current?.focus();
    },
    onError: (err) => {
      const result = classifyGateFailure(err);
      setOutcome({ result, detail: result === 'NOT_CHECKED' ? errorMessage(err) : undefined });
      remember(result, 'not checked');
      inputRef.current?.focus();
    },
  });

  const submit = (raw: string) => {
    const input = classifyGateInput(raw);
    setToken('');
    if (input.kind === 'empty') return;
    if (input.kind === 'number') {
      setOutcome({ result: 'LOOKUP' });
      setLookup(input.value);
      return;
    }
    scan.mutate(input.value);
  };

  const camera = useCameraQrScan({ onCode: submit, busy: scan.isPending });
  useEffect(() => {
    inputRef.current?.focus();
  }, [sessionId]);

  const chosen = sessions.data?.find((s: GateSession) => s.id === sessionId);

  // ── 1. Pick the show ──────────────────────────────────────────────────────────────
  if (!sessionId) {
    return (
      <div className="max-w-3xl">
        <PageHeader
          title="Check-in"
          description="Choose the show you are on the door for. Shows are listed from 24 hours before they start."
        />
        {sessions.isLoading && (
          <Card className="p-6 text-center text-text-muted">Loading shows...</Card>
        )}
        {sessions.data?.length === 0 && (
          <Card className="p-8 text-center">
            <ScanLine className="mx-auto h-8 w-8 text-text-muted" aria-hidden />
            <p className="mt-3 font-semibold text-text-primary">No shows in the next 24 hours</p>
            <p className="mt-1 text-brand-meta text-text-secondary">
              A show appears here 24 hours before it starts and stays until a few hours after it
              ends. Ask your supervisor if you expected one.
            </p>
          </Card>
        )}
        <div className="space-y-3">
          {sessions.data?.map((s: GateSession) => (
            <button
              key={s.id}
              onClick={() => setSessionId(s.id)}
              className="block w-full rounded-lg border border-border bg-background-surface p-5 text-left shadow-sm transition-colors hover:border-action-primary"
            >
              <span className="flex flex-wrap items-start justify-between gap-2">
                <span className="block min-w-0 text-brand-lead font-semibold text-text-primary [overflow-wrap:anywhere]">
                  {s.eventTitle}
                </span>
                <PhasePill phase={s.phase} startsAt={s.startsAt} />
              </span>
              <span className="mt-1 block text-brand-control text-text-secondary">
                {s.startsAtLabel}
                {s.endsAtLabel ? ` to ${s.endsAtLabel}` : ''}
                {s.timeZone ? ' (venue time)' : ''}
              </span>
              {s.venueName && (
                <span className="mt-0.5 block text-brand-meta text-text-muted">{s.venueName}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    );
  }

  // ── 2. Scan ───────────────────────────────────────────────────────────────────────
  const shown = outcome ? OUTCOME[outcome.result] : null;

  return (
    <div className="max-w-3xl">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-brand-lead font-semibold text-text-primary">
            {chosen?.eventTitle}
          </p>
          <p className="truncate text-brand-meta text-text-secondary">{chosen?.startsAtLabel}</p>
        </div>
        <Button
          variant="secondary"
          onClick={() => {
            camera.stop();
            setSessionId('');
            setOutcome(null);
            setLookup(undefined);
            setRecent([]);
          }}
        >
          Change show
        </Button>
      </div>

      {!online && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-status-warning/40 bg-tint-warning px-4 py-3 text-brand-control text-text-primary">
          <WifiOff className="h-5 w-5 shrink-0 text-status-warning" aria-hidden />
          {/*
            The truth, not a promise. This screen checks every ticket with the server and keeps
            nothing on the device. (Offline lists exist on the event's Check-in tab, only where
            offline check-in is switched on and a device was prepared in advance.)
          */}
          <span>
            <strong>No network.</strong> Tickets cannot be checked until the signal returns. Scans
            are not saved on this device.
          </span>
        </div>
      )}

      {/*
        The answer, big enough to read at arm's length in a queue.

        Colour alone never carries it: each state has its own icon and its own sentence saying
        what to DO. A supervisor should be able to glance across and see the same thing the
        worker is reading.
      */}
      <div
        role="status"
        aria-live="assertive"
        className={`mb-4 rounded-lg border p-6 text-center ${
          shown ? TONE_CLASS[shown.tone] : 'border-border bg-background-subtle text-text-muted'
        }`}
      >
        {shown ? (
          <>
            <shown.icon className="mx-auto h-12 w-12" aria-hidden />
            <p className="mt-3 font-brand-display text-brand-d2">{shown.title}</p>
            {outcome?.seat && (
              <p className="mt-1 text-brand-lead font-semibold">Seat {outcome.seat}</p>
            )}
            <p className="mt-2 text-brand-control">{shown.hint}</p>
            {outcome?.detail && <p className="mt-1 text-brand-meta">{outcome.detail}</p>}
          </>
        ) : (
          <>
            <ScanLine className="mx-auto h-12 w-12" aria-hidden />
            <p className="mt-3 text-brand-lead font-semibold">Ready to scan</p>
          </>
        )}
      </div>

      <Card className="mb-4 p-5">
        {/*
          The camera, for a phone or tablet at the door. A USB or Bluetooth scanner needs none of
          this: it types into the field below and presses Enter.
        */}
        {camera.scanning ? (
          <div className="mb-4 space-y-2">
            <video
              ref={camera.videoRef}
              className="w-full rounded-md border border-border"
              muted
              playsInline
            />
            <Button variant="secondary" className="w-full" onClick={camera.stop}>
              Stop camera
            </Button>
          </div>
        ) : (
          <Button variant="secondary" className="mb-4 w-full py-3" onClick={camera.start}>
            <Camera className="mr-2 h-5 w-5" aria-hidden />
            Scan with camera
          </Button>
        )}
        {camera.error && (
          <p
            role="alert"
            data-testid="camera-error"
            className="mb-3 text-brand-meta text-status-error"
          >
            {camera.error}
          </p>
        )}
        <label htmlFor="ticket" className="mb-2 block font-medium text-text-primary">
          Scan or type the ticket code
        </label>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(token);
          }}
        >
          <input
            id="ticket"
            ref={inputRef}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            /*
              A hardware scanner types the code and then a terminator: Enter (submits the form)
              or, on scanners configured that way, Tab. Tab would move focus off the field and
              the code would sit there unchecked, so a Tab after a code submits too. Tab on an
              empty field still moves focus, for keyboard users.
            */
            onKeyDown={(e) => {
              if (isScanTerminator(e.key, token)) {
                e.preventDefault();
                submit(token);
              }
            }}
            autoComplete="off"
            inputMode="text"
            className="w-full rounded-lg border border-border bg-background-surface px-4 py-4 text-brand-lead text-text-primary focus:border-action-primary focus:outline-none focus:ring-2 focus:ring-ring/40"
            placeholder="QR code, or a number such as TKT-1A2B3C"
          />
          <Button type="submit" className="mt-3 w-full py-4 text-brand-lead">
            {scan.isPending ? 'Checking...' : 'Check ticket'}
          </Button>
        </form>
      </Card>

      {/*
        The manual path, always beside the scanner: find a person by name, ticket number or
        booking reference and admit them by eye. A typed ticket number lands here.
      */}
      <div className="mb-4">
        <AdmitByEye
          sessionId={sessionId}
          query={lookup}
          onAdmitted={(res) => {
            const result = res.result as GateResult;
            setOutcome({ result, seat: res.ticket?.seatLabel ?? undefined });
            remember(result, res.ticket?.serial ?? res.result);
          }}
        />
      </div>

      {recent.length > 0 && (
        <Card title="Recent scans">
          <ul className="divide-y divide-border text-brand-ui">
            {recent.map((r, i) => (
              <li key={i} className="flex items-center justify-between py-2">
                <span className="font-mono text-text-secondary">{r.label}</span>
                <span className="text-text-muted">
                  {OUTCOME[r.result].title} - {recordedAt(r.at)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

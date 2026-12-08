'use client';

/*
  The building blocks every finance page in the console uses, so a figure, a status explanation
  and a lifecycle read the same on the settlement page, the payout page and anywhere after.
  Presentation only: the words come from `lib/finance-explain`, the figures from the API.
*/
import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Circle, CircleDot, Info, XCircle } from 'lucide-react';
import type { Explanation, TimelineStep, Tone } from '../lib/finance-explain';

const PANEL: Record<Tone, string> = {
  neutral: 'border-border bg-background-subtle',
  info: 'border-status-info/30 bg-tint-info',
  warning: 'border-status-warning/30 bg-tint-warning',
  success: 'border-status-success/30 bg-tint-success',
  error: 'border-status-error/30 bg-tint-error',
};
const ICON_TONE: Record<Tone, string> = {
  neutral: 'text-text-muted',
  info: 'text-status-info',
  warning: 'text-status-warning',
  success: 'text-status-success',
  error: 'text-status-error',
};

/** Why the money is where it is: what is happening, what next, who acts, and when (if known). */
export function ExplanationPanel({
  explanation,
  children,
}: {
  explanation: Explanation;
  children?: ReactNode;
}) {
  /*
    Every line in the panel is primary text. Muted and secondary greys fell below WCAG AA on the
    tinted backgrounds (3.5:1 on the dark warning tint, 4.48:1 on the light info tint).
  */
  const Icon =
    explanation.tone === 'success'
      ? CheckCircle2
      : explanation.tone === 'error'
        ? XCircle
        : explanation.tone === 'warning'
          ? AlertTriangle
          : Info;
  const facts: Array<[string, string]> = [];
  if (explanation.action) facts.push(['What happens next', explanation.action]);
  if (explanation.who) facts.push(['Who acts', explanation.who]);
  if (explanation.when) facts.push(['When', explanation.when]);
  return (
    <section
      aria-label="Status"
      data-testid="finance-explanation"
      className={`rounded-lg border px-5 py-4 ${PANEL[explanation.tone]}`}
    >
      <div className="flex items-start gap-3">
        <Icon aria-hidden className={`mt-0.5 h-5 w-5 shrink-0 ${ICON_TONE[explanation.tone]}`} />
        <div className="min-w-0 flex-1 space-y-2">
          <h2 className="text-brand-ui font-semibold text-text-primary">{explanation.title}</h2>
          <p className="text-brand-ui text-text-primary">{explanation.why}</p>
          {facts.length > 0 && (
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 pt-1 text-brand-ui sm:grid-cols-3">
              {facts.map(([term, text]) => (
                <div key={term} className="min-w-0">
                  <dt className="text-brand-meta font-semibold text-text-primary">{term}</dt>
                  <dd className="text-text-primary">{text}</dd>
                </div>
              ))}
            </dl>
          )}
          {children}
        </div>
      </div>
    </section>
  );
}

/** The lifecycle: a row of steps on a wide screen, a list on a phone. Words carry the state. */
export function FinanceTimeline({ steps, label }: { steps: TimelineStep[]; label: string }) {
  return (
    <ol
      aria-label={label}
      data-testid="finance-timeline"
      className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]"
    >
      {steps.map((step) => {
        const Icon =
          step.state === 'done'
            ? CheckCircle2
            : step.state === 'problem'
              ? XCircle
              : step.state === 'current'
                ? CircleDot
                : Circle;
        const colour =
          step.state === 'done'
            ? 'text-status-success'
            : step.state === 'problem'
              ? 'text-status-error'
              : step.state === 'current'
                ? 'text-action-primary'
                : 'text-text-muted';
        const stateWord =
          step.state === 'done'
            ? 'Done'
            : step.state === 'problem'
              ? 'Problem'
              : step.state === 'current'
                ? 'Now'
                : 'Not yet';
        return (
          <li
            key={step.key}
            className={`flex gap-2 rounded-md border px-3 py-2 sm:flex-col sm:gap-1 ${
              step.state === 'current' ? 'border-action-primary/40' : 'border-border'
            }`}
          >
            <Icon aria-hidden className={`mt-0.5 h-4 w-4 shrink-0 ${colour}`} />
            <div className="min-w-0">
              <p className="text-brand-ui font-medium text-text-primary">{step.label}</p>
              <p className="text-brand-meta text-text-muted">
                <span className="sr-only">{stateWord}. </span>
                {step.detail ?? (step.state === 'upcoming' ? 'Not yet' : stateWord)}
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export interface MoneyLine {
  label: string;
  value: string;
  /** A short explanation under the label: whose money it is, or why it is not deducted. */
  note?: string;
  strong?: boolean;
  /** Reported beside the arithmetic, not part of it. */
  muted?: boolean;
}

/** A titled list of figures with their labels and notes. No nested scroll; it grows with content. */
export function MoneySection({
  title,
  description,
  lines,
  testId,
}: {
  title: string;
  description?: string;
  lines: MoneyLine[];
  testId?: string;
}) {
  return (
    <section
      data-testid={testId}
      className="rounded-lg border border-border bg-background-elevated"
    >
      <header className="border-b border-border px-5 py-3">
        <h3 className="text-brand-ui font-semibold text-text-primary">{title}</h3>
        {description && <p className="mt-0.5 text-brand-meta text-text-muted">{description}</p>}
      </header>
      <dl className="divide-y divide-border px-5">
        {lines.map((line) => (
          <div key={line.label} className="flex items-start justify-between gap-4 py-2.5">
            <dt className="min-w-0">
              <span
                className={`text-brand-ui ${
                  line.strong
                    ? 'font-semibold text-text-primary'
                    : line.muted
                      ? 'text-text-muted'
                      : 'text-text-secondary'
                }`}
              >
                {line.label}
              </span>
              {line.note && (
                <span className="block text-brand-meta text-text-muted">{line.note}</span>
              )}
            </dt>
            <dd
              className={`shrink-0 text-right tabular-nums ${
                line.strong
                  ? 'text-brand-ui font-semibold text-text-primary'
                  : line.muted
                    ? 'text-brand-ui text-text-muted'
                    : 'text-brand-ui text-text-primary'
              }`}
            >
              {line.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

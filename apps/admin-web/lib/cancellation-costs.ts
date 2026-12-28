import type {
  CancellationCostBearer,
  CancellationCostRow,
  CancellationCostStatus,
  CancellationResponsibility,
} from '@eticketsgo/web-kit';

/**
 * The words and the allowed actions of the admin Cancellation costs page, kept out of the page so
 * they are tested without a browser. The server is the authority on every action (it refuses a
 * second decision, a member of the organization, a missing reason); this only stops the page
 * offering a button the server would refuse.
 */

export const STATUS_WORDS: Record<CancellationCostStatus, string> = {
  PENDING: 'Fee not known yet',
  UNDECIDED: 'Nobody decided who pays',
  CHARGED: 'Charged to the organizer',
  ABSORBED: 'Absorbed by ETicketsGo',
};

/** The badge colour, in the shared StatusBadge vocabulary. */
export const STATUS_BADGE: Record<CancellationCostStatus, string> = {
  PENDING: 'PENDING',
  UNDECIDED: 'UNDER_REVIEW',
  CHARGED: 'COMPLETED',
  ABSORBED: 'APPROVED',
};

export const BEARER_WORDS: Record<CancellationCostBearer, string> = {
  ORGANIZER: 'The organizer',
  PLATFORM: 'ETicketsGo',
};

export const RESPONSIBILITY_WORDS: Record<CancellationResponsibility, string> = {
  ORGANIZER_CANCELLED: 'The organizer cancelled',
  ADMIN_ORGANIZER_FAULT: "Admin cancelled: the organizer's fault",
  ADMIN_PLATFORM_FAULT: "Admin cancelled: ETicketsGo's fault",
  ADMIN_OTHER: 'Admin cancelled: another reason',
};

/** The admin cancel dialog's three choices, in the order they are offered. */
export const ADMIN_CANCEL_CHOICES: {
  value: Exclude<CancellationResponsibility, 'ORGANIZER_CANCELLED'>;
  label: string;
  effect: string;
}[] = [
  {
    value: 'ADMIN_ORGANIZER_FAULT',
    label: "The organizer's fault",
    effect: 'The organizer pays the payment processing fee the provider keeps on each refund.',
  },
  {
    value: 'ADMIN_PLATFORM_FAULT',
    label: "ETicketsGo's fault",
    effect:
      'ETicketsGo absorbs the processing fee. The organizer is not charged and gets back any fee they paid.',
  },
  {
    value: 'ADMIN_OTHER',
    label: 'Another reason',
    effect: 'You choose who pays the processing fee.',
  },
];

/** The shortest reason the server accepts. */
export const MIN_REASON = 10;

export type CostAction = 'decide' | 'enterFee' | 'waive';

/** The actions a cost still allows, in the order they are shown. Each works once. */
export function actionsFor(
  row: Pick<CancellationCostRow, 'status' | 'costBearer' | 'amountMinor'>,
): CostAction[] {
  const out: CostAction[] = [];
  if (row.status === 'UNDECIDED') out.push('decide');
  if ((row.status === 'PENDING' || row.status === 'UNDECIDED') && row.amountMinor === null) {
    out.push('enterFee');
  }
  // A charged cost may already be in a payout, and one ETicketsGo bears needs no waiver.
  if (row.status === 'UNDECIDED' || (row.status === 'PENDING' && row.costBearer === 'ORGANIZER')) {
    out.push('waive');
  }
  return out;
}

/** What one row means for the organizer's money, in a sentence. */
export function effectNote(
  row: Pick<CancellationCostRow, 'status' | 'costBearer' | 'amountMinor'>,
): string {
  switch (row.status) {
    case 'UNDECIDED':
      return "Nothing is charged. The booking is held out of the organizer's payouts until someone decides who pays.";
    case 'PENDING':
      return row.costBearer === 'ORGANIZER'
        ? "The organizer pays it. The booking is held out of their payouts until the provider's fee is known."
        : "ETicketsGo pays it. Waiting for the provider's fee, for the record only.";
    case 'CHARGED':
      return "Taken off the organizer's payouts, once.";
    case 'ABSORBED':
      return row.amountMinor === null
        ? 'ETicketsGo pays it. The figure was never known.'
        : "ETicketsGo's own cost. Never charged to the organizer.";
  }
}

/** Whether a reason is long enough to send. */
export function reasonOk(reason: string): boolean {
  return reason.trim().length >= MIN_REASON;
}

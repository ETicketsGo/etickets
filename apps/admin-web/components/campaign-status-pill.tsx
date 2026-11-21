import { Badge, type CampaignStatus } from '@eticketsgo/web-kit';
import { STATUS_WORDS, type Tone } from '../lib/campaigns';

const DOT: Record<Tone, string> = {
  success: 'bg-status-success',
  warning: 'bg-status-warning',
  error: 'bg-status-error',
  info: 'bg-status-info',
  neutral: 'bg-text-muted',
};

/**
 * A campaign's status as a dot AND words (never colour alone), in the organizer console's own
 * words: "Sent", "Sent, some failed", "Starting". `StatusBadge` would colour SENDING, QUEUED and
 * PARTIALLY_FAILED grey, because its shared map does not know them.
 */
export function CampaignStatusPill({ status }: { status: CampaignStatus }) {
  const w = STATUS_WORDS[status] ?? { label: status, tone: 'neutral' as Tone };
  return (
    <Badge tone={w.tone}>
      <span className={`h-1.5 w-1.5 rounded-full ${DOT[w.tone]}`} aria-hidden />
      {w.label}
    </Badge>
  );
}

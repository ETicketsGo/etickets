import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DeleteEventDialog, deleteDialogCopy, deleteOutcomeMessage } from './delete-event-dialog';

/*
  "Delete event" says what it will do before it does it. A draft nobody else has seen is
  deleted; an event the ETicketsGo team has seen is archived, and the organizer is asked why
  (on PROD an approved, published event was deleted with nothing left to trace it, 2026-12-13).
*/
const withClient = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>
);

describe('the delete event dialog', () => {
  it('deletes a fresh draft outright, with no reason asked', () => {
    const copy = deleteDialogCopy('DELETE', 'Scratch draft');
    expect(copy.askReason).toBe(false);
    expect(copy.body).toBe(
      'Scratch draft will be deleted, with its sessions, ticket types and images. This cannot be undone.',
    );
  });

  it('says a reviewed event is archived, not erased, and asks why', () => {
    const copy = deleteDialogCopy('ARCHIVE', 'Pipecleaners Workshop');
    expect(copy.askReason).toBe(true);
    expect(copy.body).toContain('will be archived rather than erased');
    expect(copy.body).toContain('Buyers can no longer find it or buy tickets');
    expect(copy.body).toContain('our team is told');
  });

  it('treats an unknown answer as an archive, which loses nothing', () => {
    expect(deleteDialogCopy(undefined, 'X').askReason).toBe(true);
    expect(deleteDialogCopy(null, 'X').askReason).toBe(true);
  });

  it('thanks the organizer for what actually happened', () => {
    expect(deleteOutcomeMessage({ outcome: 'DELETED' })).toBe('Event deleted.');
    expect(deleteOutcomeMessage({ outcome: 'ARCHIVED' })).toBe(
      'Event removed from your list and archived. Buyers can no longer see it.',
    );
  });

  it('renders the reason box only when the event will be archived, in plain ASCII', () => {
    const props = { open: true, busy: false, onClose: () => {}, onConfirm: () => {} };
    const archive = renderToStaticMarkup(
      withClient(<DeleteEventDialog {...props} title="Pipecleaners Workshop" removal="ARCHIVE" />),
    );
    expect(archive).toContain('Why are you deleting it?');
    const remove = renderToStaticMarkup(
      withClient(<DeleteEventDialog {...props} title="Scratch" removal="DELETE" />),
    );
    expect(remove).not.toContain('Why are you deleting it?');
    for (const removal of ['ARCHIVE', 'DELETE'] as const) {
      const c = deleteDialogCopy(removal, 'T');
      // eslint-disable-next-line no-control-regex
      expect(`${c.heading} ${c.body} ${c.confirm}`).toMatch(/^[\x00-\x7F]*$/);
    }
  });
});

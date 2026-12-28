import { describe, expect, it } from 'vitest';
import { EVENT_STATUS_TABS } from './event-list';

describe('the admin event list tabs', () => {
  it('has an Archived tab, where an organizer-deleted reviewed event is kept', () => {
    expect(EVENT_STATUS_TABS).toContainEqual({ value: 'ARCHIVED', label: 'Archived' });
  });
});

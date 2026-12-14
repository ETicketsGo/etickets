import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangeReasonFields, NO_WHY, whyToSend } from './change-reason-fields';

const options = {
  enabled: true,
  accountDeletionReasons: [],
  eventChangeReasons: ['LOW_SALES', 'OTHER'],
  eventChangeActions: ['CANCEL', 'DELETE', 'PAUSE'],
};

describe('the optional Why? fields', () => {
  it('shows nothing while the questions are switched off or not yet known', () => {
    const props = { value: NO_WHY, onChange: vi.fn(), idPrefix: 't' };
    expect(
      renderToStaticMarkup(
        <ChangeReasonFields {...props} options={{ ...options, enabled: false }} />,
      ),
    ).toBe('');
    expect(renderToStaticMarkup(<ChangeReasonFields {...props} options={undefined} />)).toBe('');
  });

  it('offers the reasons in plain words, with a way to skip', () => {
    const html = renderToStaticMarkup(
      <ChangeReasonFields options={options} value={NO_WHY} onChange={vi.fn()} idPrefix="t" />,
    );
    expect(html).toContain('Prefer not to say');
    expect(html).toContain('Not enough tickets sold');
    expect(html).toContain('Something else');
    expect(html).toContain('maxLength="1000"');
  });

  it('sends nothing when nothing was picked or written', () => {
    expect(whyToSend(NO_WHY)).toBeNull();
    expect(whyToSend({ reason: '', comment: '   ' })).toBeNull();
  });

  it('sends what was given, trimmed', () => {
    expect(whyToSend({ reason: 'LOW_SALES', comment: '' })).toEqual({ reason: 'LOW_SALES' });
    expect(whyToSend({ reason: '', comment: ' rain ' })).toEqual({ comment: 'rain' });
  });
});

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataTable } from './components';

/*
  A money column lines up by its decimal point: the header and every cell right-align and the
  digits are tabular. Other columns are untouched.
*/
describe('DataTable numeric columns', () => {
  const rows = [
    { id: 'a', name: 'Saltwater Lines', amount: 'Rs 1,111.11' },
    { id: 'b', name: 'Free Meetup', amount: 'Rs 8,888.88' },
  ];
  const html = renderToStaticMarkup(
    <DataTable
      rows={rows}
      rowKey={(r) => r.id}
      columns={[
        { key: 'name', header: 'Event', render: (r) => r.name },
        { key: 'amount', header: 'Amount', render: (r) => r.amount, numeric: true },
      ]}
    />,
  );

  it('right-aligns the header and every cell of a numeric column, in tabular figures', () => {
    const th = html.match(/<th[^>]*>Amount<\/th>/)?.[0] ?? '';
    expect(th).toContain('text-right tabular-nums');
    expect(html.match(/<td[^>]*text-right tabular-nums[^>]*>Rs /g)).toHaveLength(2);
  });

  it('leaves the other columns alone', () => {
    const th = html.match(/<th[^>]*>Event<\/th>/)?.[0] ?? '';
    expect(th).not.toContain('text-right');
  });
});

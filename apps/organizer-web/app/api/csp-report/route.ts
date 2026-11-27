import { createCspReportHandler } from '@eticketsgo/web-kit/csp-report-route';

// Content-Security-Policy violation reports (report-only phase). Scrubbed, bounded, always 204.
export const dynamic = 'force-dynamic';

export const POST = createCspReportHandler('organizer-web');

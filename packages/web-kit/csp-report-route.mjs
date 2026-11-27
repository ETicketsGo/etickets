/*
  The handler behind POST /api/csp-report in each web app (see csp.mjs). Public by necessity -
  browsers send reports without credentials - so it is cheap, bounded and says nothing back:
  at most 16 KB read, at most 300 reports logged per minute per instance, every record scrubbed,
  always 204.
*/
import { scrubCspReports } from './csp.mjs';

const MAX_BYTES = 16 * 1024;
const PER_MINUTE = 300;
let windowStart = 0;
let logged = 0;

export function createCspReportHandler(app, log = (line) => console.warn(line)) {
  return async function POST(request) {
    try {
      const len = Number(request.headers.get('content-length') ?? 0);
      if (len <= MAX_BYTES) {
        const text = (await request.text()).slice(0, MAX_BYTES);
        const now = Date.now();
        if (now - windowStart > 60_000) {
          windowStart = now;
          logged = 0;
        }
        for (const record of scrubCspReports(text)) {
          if (logged >= PER_MINUTE) break;
          logged++;
          log(`[csp-report] ${JSON.stringify({ app, ...record })}`);
        }
      }
    } catch {
      // A malformed report is not our problem to report.
    }
    return new Response(null, { status: 204 });
  };
}

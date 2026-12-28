export type CspApp = 'customer-web' | 'organizer-web' | 'admin-web';
export function buildCsp(options: {
  app: CspApp;
  apiUrls?: (string | undefined)[];
  imageOrigins?: string[];
  sentryDsn?: string;
}): string;
export function cspReportOnlyHeader(options: {
  app: CspApp;
  env?: Record<string, string | undefined>;
}): { key: string; value: string } | null;
export function scrubUrl(value: unknown): string | null;
export interface ScrubbedCspReport {
  directive: string | null;
  blocked: string | null;
  page: string | null;
  source: string | null;
  line: number | null;
  column: number | null;
  disposition: string | null;
}
export function scrubCspReports(rawText: string): ScrubbedCspReport[];

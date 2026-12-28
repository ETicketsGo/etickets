export const DEFAULT_TRACES_SAMPLE_RATE: number;
export function redactText(text: string): string;
export function redactValue(value: unknown, depth?: number): unknown;
export function scrubSentryBreadcrumb<T extends object>(crumb: T): T;
export function scrubSentryEvent<T extends object>(event: T): T;
export function validDsn(dsn: unknown): string | null;
export function normaliseEnvironment(raw: string | undefined): string;
export interface WebSentryOptions {
  dsn: string;
  environment: string;
  release: string | undefined;
  initialScope: { tags: Record<string, string> };
  tracesSampleRate: number;
  replaysSessionSampleRate: number;
  replaysOnErrorSampleRate: number;
  sendDefaultPii: false;
  ignoreErrors: string[];
  denyUrls: RegExp[];
  // The scrubbers are generic over the event shape, so any Sentry event type fits.
  beforeSend: (event: any) => any;
  beforeSendTransaction: (event: any) => any;
  beforeBreadcrumb: (crumb: any) => any;
}
export function buildSentryOptions(input: {
  app: string;
  side: 'client' | 'server';
  dsn?: string;
  environment?: string;
  release?: string;
  tracesSampleRate?: string | number;
}): WebSentryOptions | null;
export function serverSentryOptions(
  app: string,
  env: Record<string, string | undefined>,
): WebSentryOptions | null;

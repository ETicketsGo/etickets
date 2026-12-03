import type { CspApp } from './csp.mjs';
export function createCspReportHandler(
  app: CspApp,
  log?: (line: string) => void,
): (request: Request) => Promise<Response>;

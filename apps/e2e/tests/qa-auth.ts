import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';
import { QA_PASSWORD } from './qa-target';

/**
 * Signing in to deployed QA, including its second factor.
 *
 * QA's administrator has MFA switched on (as production's does), so a password alone returns
 * `mfaRequired` and a challenge, not tokens. The admin suites used to stop there and fail on a
 * console that never signed in. They now answer the challenge the way the authenticator app
 * does: a time-based code (RFC 6238: SHA-1, 6 digits, 30 seconds) from the account's TOTP
 * secret, which comes from the environment (`QA_ADMIN_TOTP_SECRET`, base32) and is never
 * written into the repository. Nothing is skipped or switched off on the server.
 */
export const QA_ADMIN_TOTP_SECRET = process.env.QA_ADMIN_TOTP_SECRET ?? '';
export const QA_MFA_SKIP_REASON =
  'set QA_ADMIN_TOTP_SECRET (the QA admin authenticator secret) to sign in past MFA';

const API = process.env.API_URL ?? 'https://api-qa-f580.up.railway.app/api';

function base32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').replace(/\s/g, '').toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error('QA_ADMIN_TOTP_SECRET is not base32');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/* The server refuses a code twice in one 30-second step (replay guard), so a second sign-in in
   the same step waits for the next one rather than failing. The last step is kept in a file,
   not in memory: Playwright starts a fresh worker after a failed test, and a worker that forgot
   the step reused it and was refused (QA, 2026-12-08). One worker per QA run. */
const LAST_STEP = join(tmpdir(), 'etg-qa-totp-last-step');
async function freshCode(secret: string): Promise<string> {
  let last = -1;
  try {
    last = Number(readFileSync(LAST_STEP, 'utf8')) || -1;
  } catch {
    /* first sign-in on this machine */
  }
  let step = Math.floor(Date.now() / 30_000);
  if (step <= last) {
    await new Promise((r) => setTimeout(r, (last + 1) * 30_000 - Date.now() + 500));
    step = Math.floor(Date.now() / 30_000);
  }
  writeFileSync(LAST_STEP, String(step));
  return totp(secret, step);
}

export interface QaTokens {
  accessToken: string;
  refreshToken: string;
}

/** Password, then the second factor when the account asks for one. Fails loudly either way. */
export async function qaSignIn(request: APIRequestContext, email: string): Promise<QaTokens> {
  const res = await request.post(`${API}/auth/login`, {
    data: { email, password: QA_PASSWORD },
  });
  expect(res.ok(), `login failed for ${email}: ${res.status()}`).toBe(true);
  let body = await res.json();
  if (body.mfaRequired) {
    expect(QA_ADMIN_TOTP_SECRET, QA_MFA_SKIP_REASON).not.toBe('');
    const verify = await request.post(`${API}/auth/mfa/verify`, {
      data: { challengeToken: body.challengeToken, code: await freshCode(QA_ADMIN_TOTP_SECRET) },
    });
    expect(verify.ok(), `MFA verify failed for ${email}: ${verify.status()}`).toBe(true);
    body = await verify.json();
  }
  expect(body.accessToken, `no session for ${email}`).toBeTruthy();
  return { accessToken: body.accessToken, refreshToken: body.refreshToken };
}

import { HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AppException, ErrorCodes } from './errors';

/**
 * Where to send somebody who is leaving this API and coming back.
 *
 * ── THE RECURRING BUG THIS EXISTS TO END ───────────────────────────────────────────
 * Five variables on this platform have shipped a `http://localhost:…` default, and every
 * one of them failed silently in a deployed environment, because a default is not a
 * missing value — nothing is unset, so nothing complains:
 *
 *   1. `ORGANIZER_WEB_URL`      dead invite links on QA for an hour
 *   2. the password-reset link  a reset that could not be opened
 *   3. `RAZORPAY_CALLBACK_URL`  a paying customer returned to a laptop, AFTER the money moved
 *   4. `STRIPE_SUCCESS_URL`     the same thing, waiting for the first Stripe key
 *   5. `STRIPE_CONNECT_*`       an organizer sent to localhost mid-onboarding
 *
 * The first three were found in production-shaped environments, one of them by a paying
 * customer's redirect. The last two were found by reading, before Stripe was configured,
 * which is the only reason they are cheap.
 *
 * So the rule, applied here rather than repeated at each call site: a URL a human will be
 * redirected to is DERIVED from the one variable that already knows where that site lives,
 * and if that is unset the request FAILS LOUDLY outside local development. An explicit
 * override stays available for the case derivation cannot cover — a return path that must
 * land somewhere other than the obvious site.
 */

/** Which site a person is being returned to. Each has one variable that knows its origin. */
type Site = 'customer' | 'organizer' | 'admin';

const SITE_VARIABLE: Record<Site, string> = {
  customer: 'CUSTOMER_WEB_URL',
  organizer: 'ORGANIZER_WEB_URL',
  admin: 'ADMIN_WEB_URL',
};

/** Only ever used when APP_ENV says this is a developer's machine. */
const LOCAL_ORIGIN: Record<Site, string> = {
  customer: 'http://localhost:3000',
  organizer: 'http://localhost:3001',
  admin: 'http://localhost:3002',
};

export interface RedirectUrlOptions {
  /**
   * The variable a deployment may set to override the derivation entirely. Optional: a link
   * that must always land on the site itself (a share link, an event's public page) has no
   * reason to be pointed anywhere else.
   */
  overrideVariable?: string;
  /** Which site the person is going back to. */
  site: Site;
  /** Path on that site, with a leading slash. */
  path: string;
  /** Appended verbatim — for provider placeholders like `{CHECKOUT_SESSION_ID}`. */
  query?: string;
  /** Named in the error, so the message says which journey broke. */
  purpose: string;
}

export function redirectUrl(config: ConfigService, options: RedirectUrlOptions): string {
  const explicit = options.overrideVariable
    ? config.get<string>(options.overrideVariable)?.trim()
    : undefined;
  if (explicit) return explicit;

  const variable = SITE_VARIABLE[options.site];
  const origin = config.get<string>(variable)?.trim();
  const suffix = `${options.path}${options.query ? `?${options.query}` : ''}`;
  if (origin) return `${origin.replace(/\/+$/, '')}${suffix}`;

  const appEnv = config.get<string>('APP_ENV') ?? 'LOCAL';
  /*
    APP_ENV, not NODE_ENV. QA and UAT both run with NODE_ENV=production, so a guard keyed
    on NODE_ENV would treat them as production — which is right here by luck, but has been
    wrong elsewhere on this platform often enough to be worth stating.
  */
  if (['LOCAL', 'DEV'].includes(appEnv)) return `${LOCAL_ORIGIN[options.site]}${suffix}`;

  throw new AppException(
    ErrorCodes.INTERNAL,
    `Cannot build the ${options.purpose} URL: ${variable}` +
      `${options.overrideVariable ? ` (or ${options.overrideVariable})` : ''} is not set, ` +
      `so the person would be sent to localhost.`,
    HttpStatus.INTERNAL_SERVER_ERROR,
    { appEnv, purpose: options.purpose },
  );
}

/**
 * A page in the admin console, for a link in a message to staff - or null when this deployment
 * does not say where its console lives.
 *
 * Null rather than the error `redirectUrl` raises: a link in a notification is a convenience,
 * and a missing ADMIN_WEB_URL must cost the button, never the message or the action that sent
 * it (an organizer's submission must not fail because staff mail could not link).
 */
export function adminConsoleLink(config: ConfigService, path: string): string | null {
  try {
    return redirectUrl(config, { site: 'admin', path, purpose: 'admin console link' });
  } catch {
    return null;
  }
}

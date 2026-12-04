import { ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { STACK_LIMIT, serverErrorLine, summarizeThrown } from './error-log-line';
import { PaymentErrorCode, PaymentProviderError } from '../payments/domain/payment-errors';

jest.mock('../observability/sentry', () => ({
  ...jest.requireActual('../observability/sentry'),
  captureException: jest.fn(),
}));

/**
 * Every 5xx writes ONE line of JSON that is enough on its own.
 *
 * A 500 on the payment endpoint was logged as the filter's human line plus a single empty line:
 * the stack went to stderr as a separate multi-line write, and none of it was kept. These tests
 * pin the replacement: one line, every thrown shape described, nothing personal in it.
 */

const SECRETS = [
  '4111111111111111',
  '4111 1111 1111 1111',
  'buyer@example.com',
  '+919876543210',
  '9876543210',
  'rzp_live_SECRETVALUE',
  'sk_live_abcdef',
  'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln',
  'asha@okicici',
  'Asha Kumari',
  '482913',
];

function run(exception: unknown, url = '/api/bookings/ckbooking1/pay?token=abc') {
  const lines: string[] = [];
  const json = jest.fn();
  const res = { status: jest.fn(() => ({ json })) };
  const req = { method: 'POST', url, originalUrl: url, correlationId: 'corr-123' };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as unknown as ArgumentsHost;
  const filter = new AllExceptionsFilter();
  filter.sink = (line) => lines.push(line);
  filter.catch(exception, host);
  return { lines, res };
}

function only(lines: string[]): Record<string, unknown> {
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain('\n');
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

describe('the structured 5xx line', () => {
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorSpy.mockRestore());

  it('carries correlation id, method, redacted path, status, area, name, message and stack', () => {
    const rec = only(
      run(new TypeError("Cannot read properties of undefined (reading 'status')")).lines,
    );
    expect(rec).toMatchObject({
      level: 'error',
      event: 'http_server_error',
      correlationId: 'corr-123',
      method: 'POST',
      path: '/api/bookings/ckbooking1/pay',
      status: 500,
      area: 'checkout',
      errorName: 'TypeError',
      errorMessage: "Cannot read properties of undefined (reading 'status')",
    });
    expect(String(rec.stack)).toContain('TypeError');
    expect(String(rec.stack)).toContain('\n    at '); // the stack, collapsed into the same line
    expect(String(rec.message)).toContain('POST /api/bookings/ckbooking1/pay');
    expect(String(rec.path)).not.toContain('token');
  });

  it('the human line no longer passes a second argument that becomes a separate write', () => {
    run(new Error('x'));
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]).toHaveLength(1);
  });

  it('an Error with an empty or missing stack still says what it was', () => {
    const empty = new Error('no stack here');
    empty.stack = '';
    const recA = only(run(empty).lines);
    expect(recA).toMatchObject({
      errorName: 'Error',
      errorMessage: 'no stack here',
      stack: '(no stack)',
    });

    const missing = new Error('gone');
    Object.defineProperty(missing, 'stack', { value: undefined });
    expect(only(run(missing).lines)).toMatchObject({ errorMessage: 'gone', stack: '(no stack)' });

    const blank = new Error('');
    expect(only(run(blank).lines).errorMessage).toBe('(empty message)');
  });

  it('a Prisma-style message that starts with a newline is collapsed and its code kept', () => {
    const prisma = Object.assign(
      new Error(
        '\nInvalid `prisma.payment.update()` invocation:\n\n\nAn operation failed because it depends on one or more records that were required but not found.',
      ),
      { name: 'PrismaClientKnownRequestError', code: 'P2025', clientVersion: '5.22.0' },
    );
    const rec = only(run(prisma).lines);
    expect(rec.errorName).toBe('PrismaClientKnownRequestError');
    expect(rec.errorCode).toBe('P2025');
    expect(
      String(rec.errorMessage).startsWith('Invalid `prisma.payment.update()` invocation:'),
    ).toBe(true);
    expect(String(rec.message)).toContain('P2025');
  });

  it('a plain object (an SDK rejection) is described, with its code, never [object Object]', () => {
    const rec = only(
      run({ statusCode: 502, error: { code: 'SERVER_ERROR', description: 'upstream down' } }).lines,
    );
    expect(rec.errorName).toBe('thrown object');
    expect(rec.errorCode).toBe('SERVER_ERROR HTTP_502');
    expect(String(rec.errorMessage)).toContain('upstream down');
    expect(String(rec.errorMessage)).not.toContain('[object Object]');
  });

  it.each([
    [undefined, 'thrown undefined'],
    [null, 'thrown null'],
    ['a string', 'thrown string'],
    [42, 'thrown number'],
  ])('a thrown %p is reported by its shape', (value, name) => {
    const rec = only(run(value).lines);
    expect(rec.errorName).toBe(name);
    expect(rec.status).toBe(500);
  });

  it('a circular object does not break the line', () => {
    const a: Record<string, unknown> = { code: 'LOOP' };
    a.self = a;
    const rec = only(run(a).lines);
    expect(rec.errorCode).toBe('LOOP');
  });

  it('a normalized provider error keeps provider, code and the cause name', () => {
    const err = new PaymentProviderError(
      PaymentErrorCode.PROVIDER_UNAVAILABLE,
      'Razorpay could not be reached to create the order.',
      'razorpay',
      new TypeError("Cannot read properties of undefined (reading 'status')"),
    );
    const { lines, res } = run(err);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
    const rec = only(lines);
    expect(rec).toMatchObject({
      status: 503,
      errorName: 'PaymentProviderError',
      errorCode: 'PROVIDER_UNAVAILABLE',
      provider: 'razorpay',
      cause: { errorName: 'TypeError' },
    });
  });

  it('4xx writes no structured line', () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(run(new HttpException('nope', HttpStatus.BAD_REQUEST)).lines).toHaveLength(0);
  });

  it('caps a huge stack and message, and stays one line', () => {
    const big = new Error('m'.repeat(5000));
    big.stack = `Error: big\n${'    at frame (file.js:1:1)\n'.repeat(1000)}`;
    const rec = only(run(big).lines);
    expect(String(rec.errorMessage).length).toBeLessThan(600);
    expect(String(rec.stack).length).toBeLessThan(STACK_LIMIT + 50);
  });

  describe('redaction', () => {
    const leaks = (line: string) => SECRETS.filter((s) => line.includes(s));

    it('an object holding card, email, phone, token, UPI, name and OTP fields leaks none of them', () => {
      const { lines } = run({
        statusCode: 400,
        card: { number: '4111111111111111', cvv: '123' },
        email: 'buyer@example.com',
        contact: '+919876543210',
        phone: '9876543210',
        key_secret: 'rzp_live_SECRETVALUE',
        token: 'sk_live_abcdef',
        headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln' },
        vpa: 'asha@okicici',
        buyerName: 'Asha Kumari',
        name: 'Asha Kumari',
        otp: '482913',
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: 'card 4111 1111 1111 1111 for buyer@example.com',
        },
      });
      expect(leaks(lines[0])).toEqual([]);
      expect(lines[0]).toContain('BAD_REQUEST_ERROR');
    });

    it('an Error whose MESSAGE and STACK echo personal data leaks none of it', () => {
      const err = new Error(
        'Invalid `prisma.booking.create()` invocation: { buyerName: "Asha Kumari", buyerEmail: "buyer@example.com", buyerPhone: "+919876543210", card: "4111111111111111" } upi asha@okicici otp 482913 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln key_secret=rzp_live_SECRETVALUE',
      );
      const { lines } = run(err);
      expect(leaks(lines[0])).toEqual([]);
      // The message also sits in the stack header: that copy is scrubbed too.
      expect(JSON.parse(lines[0]).stack).toContain('[redacted]');
    });

    it('a provider error whose cause holds personal data leaks none of it', () => {
      const err = new PaymentProviderError(
        PaymentErrorCode.PROVIDER_UNAVAILABLE,
        'Razorpay refused the order (HTTP 502 SERVER_ERROR).',
        'razorpay',
        {
          statusCode: 502,
          error: { code: 'BAD_REQUEST_ERROR', description: 'buyer@example.com 9876543210' },
        },
      );
      const { lines } = run(err);
      expect(lines).toHaveLength(1);
      expect(leaks(lines[0])).toEqual([]);
    });
  });

  it('serverErrorLine and summarizeThrown never throw, whatever they are given', () => {
    const hostile = {
      get code() {
        throw new Error('getter');
      },
    };
    expect(() => summarizeThrown(hostile)).not.toThrow();
    expect(() =>
      serverErrorLine(
        { correlationId: 'c', method: 'GET', path: '/', status: 500, area: 'other' },
        hostile,
      ),
    ).not.toThrow();
  });
});

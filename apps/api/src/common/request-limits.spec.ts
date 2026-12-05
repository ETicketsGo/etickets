import {
  Body,
  Controller,
  INestApplication,
  Logger,
  Module,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'node:net';
import { z } from 'zod';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  MAX_ARRAY_LENGTH,
  MAX_DEPTH,
  MAX_ERROR_FIELDS,
  configureRequestLimits,
  payloadShapeViolation,
} from './request-limits';

/*
  The real Nest + Express stack with the production body parsers and guard, against a tiny
  controller. Proves what a hostile or broken client gets back, and that the raw body the
  payment webhooks verify signatures against is still captured.
*/

const itemsSchema = z.object({ items: z.array(z.string()).max(10) });

@Controller('t')
class ProbeController {
  @Post('echo')
  echo(@Body(new ZodValidationPipe(itemsSchema)) body: z.infer<typeof itemsSchema>) {
    return { n: body.items.length };
  }

  @Post('raw')
  raw(@Req() req: { rawBody?: Buffer }) {
    return { raw: req.rawBody?.toString('utf8') ?? null };
  }

  @Post('form')
  form(@Body() body: unknown, @Query() query: unknown) {
    return { body, query };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

let app: INestApplication;
let base: string;

beforeAll(async () => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const mod = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
  app = mod.createNestApplication({ rawBody: true, logger: false });
  app.setGlobalPrefix('api');
  configureRequestLimits(app);
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/t`;
});
afterAll(async () => {
  await app?.close();
  jest.restoreAllMocks();
});

async function post(path: string, body: string, type = 'application/json') {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': type }, body });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, json, bytes: text.length };
}

const nest = (depth: number): unknown => {
  let v: unknown = 1;
  for (let i = 0; i < depth; i++) v = { a: v };
  return v;
};

describe('request limits at the API boundary', () => {
  it('a normal request passes', async () => {
    const r = await post('/echo', JSON.stringify({ items: ['a', 'b'] }));
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ n: 2 });
  });

  it('a body over 100 KB is refused with 413 in the standard envelope', async () => {
    const r = await post('/echo', JSON.stringify({ items: ['x'.repeat(110_000)] }));
    expect(r.status).toBe(413);
    expect(r.json).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(typeof r.json.correlationId).toBe('string');
  });

  it('malformed JSON is a 400, not a 500 or an HTML page', async () => {
    for (const bad of ['{"items": [', '{items: 1}', '\u0000\u0001', '[[[[']) {
      const r = await post('/echo', bad);
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
  });

  it(`nesting deeper than ${MAX_DEPTH} levels is refused before any schema runs`, async () => {
    const r = await post('/echo', JSON.stringify({ items: nest(200) }));
    expect(r.status).toBe(413);
    expect(r.json.message).toMatch(/nested more than/);
  });

  it(`a list longer than ${MAX_ARRAY_LENGTH} items is refused`, async () => {
    const r = await post(
      '/echo',
      JSON.stringify({ items: new Array(MAX_ARRAY_LENGTH + 1).fill(0) }),
    );
    expect(r.status).toBe(413);
    expect(r.json.message).toMatch(/more than 10000 items/);
  });

  it('thousands of wrong items: one short answer, never a response bigger than the request', async () => {
    const body = JSON.stringify({ items: new Array(9_000).fill(0) });
    const r = await post('/echo', body);
    expect(r.status).toBe(400);
    const fields = (r.json.details as { fields: Record<string, string[]>; truncated?: boolean })
      .fields;
    expect(Object.keys(fields).length).toBeLessThanOrEqual(MAX_ERROR_FIELDS);
    expect((r.json.details as { truncated?: boolean }).truncated).toBe(true);
    expect(r.bytes).toBeLessThan(body.length);
  });

  it('deeply nested form fields are bounded too', async () => {
    const deep = 'a' + '[b]'.repeat(40) + '=1';
    const r = await post('/form', deep, 'application/x-www-form-urlencoded');
    // Nesting past the parser's depth is the client's fault: a 400 in our envelope, never a 500.
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('too many form parameters is a 413 that says so', async () => {
    const many = Array.from({ length: 1_500 }, (_, i) => `k${i}=1`).join('&');
    const r = await post('/form', many, 'application/x-www-form-urlencoded');
    expect(r.status).toBe(413);
    expect(r.json).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'The request has too many form fields.',
    });
  });

  it('keeps the exact raw body that webhook signatures are checked against', async () => {
    const raw = '{"event":"payment.captured",  "x": 1}';
    const r = await post('/raw', raw);
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ raw });
  });
});

describe('payloadShapeViolation', () => {
  it('accepts ordinary payloads and the largest legitimate shapes', () => {
    expect(payloadShapeViolation({ a: [1, 2, { b: 'c' }] })).toBeNull();
    expect(payloadShapeViolation(new Array(8_000).fill({ row: 'A', n: 1 }))).toBeNull();
    expect(payloadShapeViolation(nest(MAX_DEPTH - 1))).toBeNull();
    expect(payloadShapeViolation(null)).toBeNull();
    expect(payloadShapeViolation('text')).toBeNull();
  });

  it('refuses over-deep, over-long and over-wide values without recursing', () => {
    expect(payloadShapeViolation(nest(100_000))).toMatch(/nested/);
    expect(payloadShapeViolation(new Array(MAX_ARRAY_LENGTH + 1).fill(1))).toMatch(/items/);
    const wide: Record<string, number> = {};
    for (let i = 0; i <= 10_000; i++) wide['k' + i] = i;
    expect(payloadShapeViolation(wide)).toMatch(/fields/);
    const many = Array.from({ length: 20 }, () => new Array(6_000).fill(1));
    expect(payloadShapeViolation(many)).toMatch(/values in all/);
  });

  it('the pipe applies the same guard to values that did not come through the body parser', () => {
    const pipe = new ZodValidationPipe(z.any());
    expect(() => pipe.transform(nest(50), { type: 'param' })).toThrow(/too large/);
  });
});

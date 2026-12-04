import { Logger } from '@nestjs/common';
import { WebhookProcessingStatus } from '@eticketsgo/shared-types';
import { DeliveryWebhookService } from './delivery-webhook.service';
import { parseSesEvent, sesOpsAlertKind } from './delivery-webhook.parsers';

/**
 * SES events about an OPS ALERT email are recorded PROCESSED and logged, never dead-lettered.
 *
 * Ops alerts go straight to the email transport and are not Notification rows, so nothing ever
 * correlates their message id. Every Send and Delivery event for one was held as
 * AWAITING_CORRELATION and then dead-lettered. The alert sender now tags the email
 * (`etg-message=ops-alert`, `etg-ops-alert-kind=<KIND>`), SES echoes the tags in `mail.tags`,
 * and the webhook recognises them. A customer notification carries no such tag and is handled
 * exactly as before.
 */

const SECRET = 'path-secret';

function sesEnvelope(eventType: string, messageId: string, tags?: Record<string, string[]>) {
  const message: Record<string, unknown> = {
    eventType,
    mail: {
      messageId,
      timestamp: '2026-12-04T07:00:00.000Z',
      destination: ['ops@example.com'],
      ...(tags ? { tags } : {}),
    },
  };
  if (eventType === 'Delivery') message.delivery = { timestamp: '2026-12-04T07:00:01.000Z' };
  if (eventType === 'Bounce') {
    message.bounce = {
      bounceType: 'Permanent',
      bouncedRecipients: [{ emailAddress: 'ops@example.com', diagnosticCode: '550 no such user' }],
    };
  }
  return { Type: 'Notification', Message: JSON.stringify(message) };
}

const OPS_TAGS = {
  'ses:configuration-set': ['etg-events'],
  'etg-message': ['ops-alert'],
  'etg-ops-alert-kind': ['BACKUP_UNHEALTHY'],
};

function makeService() {
  const rows = new Map<string, { id: string; processingStatus: string }>();
  const prisma = {
    webhookEvent: {
      createMany: jest.fn(
        async ({
          data,
        }: {
          data: { provider: string; providerEventId: string; processingStatus: string }[];
        }) => {
          const d = data[0];
          const key = `${d.provider}|${d.providerEventId}`;
          if (rows.has(key)) return { count: 0 };
          rows.set(key, { id: `row_${rows.size + 1}`, processingStatus: d.processingStatus });
          return { count: 1 };
        },
      ),
      findUnique: jest.fn(
        async ({
          where,
        }: {
          where: { provider_providerEventId: { provider: string; providerEventId: string } };
        }) => {
          const k = where.provider_providerEventId;
          return rows.get(`${k.provider}|${k.providerEventId}`) ?? null;
        },
      ),
      update: jest.fn(
        async ({ where, data }: { where: { id: string }; data: { processingStatus: string } }) => {
          for (const row of rows.values())
            if (row.id === where.id) row.processingStatus = data.processingStatus;
        },
      ),
    },
  };
  const recorder = { applyProviderEvent: jest.fn(async () => 'unknown') };
  const metrics = { recordNotificationWebhook: jest.fn(), recordNotificationDelivery: jest.fn() };
  const service = new DeliveryWebhookService(
    prisma as never,
    { get: (k: string) => (k === 'SES_WEBHOOK_SECRET' ? SECRET : undefined) } as never,
    recorder as never,
    metrics as never,
    { verify: async () => ({ ok: true }) } as never,
  );
  return { service, rows, recorder, metrics };
}

describe('ops-alert SES events', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('reads the kind from the tags, and nothing from untagged mail', () => {
    expect(sesOpsAlertKind({ mail: { tags: OPS_TAGS } })).toBe('BACKUP_UNHEALTHY');
    expect(sesOpsAlertKind({ mail: { tags: { 'ses:configuration-set': ['x'] } } })).toBeNull();
    expect(sesOpsAlertKind({ mail: {} })).toBeNull();
    // Tagged as an ops alert but with a kind that is not one: still an ops alert, kind unknown.
    expect(
      sesOpsAlertKind({
        mail: { tags: { 'etg-message': ['ops-alert'], 'etg-ops-alert-kind': ['<b>'] } },
      }),
    ).toBe('UNKNOWN');
    const [event] = parseSesEvent(JSON.parse(sesEnvelope('Delivery', 'm1', OPS_TAGS).Message));
    expect(event.opsAlertKind).toBe('BACKUP_UNHEALTHY');
  });

  it('Send and Delivery for an ops alert are stored PROCESSED, logged, and never sent to the recorder', async () => {
    const { service, rows, recorder, metrics } = makeService();
    for (const type of ['Send', 'Delivery']) {
      await service.ses({
        secret: SECRET,
        headers: {},
        body: sesEnvelope(type, 'ops-msg-1', OPS_TAGS),
      });
    }
    expect(recorder.applyProviderEvent).not.toHaveBeenCalled();
    expect([...rows.values()].map((r) => r.processingStatus)).toEqual([
      WebhookProcessingStatus.PROCESSED,
      WebhookProcessingStatus.PROCESSED,
    ]);
    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('ops alert BACKUP_UNHEALTHY delivered (ops-msg-1)');
    expect(metrics.recordNotificationWebhook).toHaveBeenCalledWith('ses', 'ops_alert');
    // No address in any line.
    expect([...lines, ...warnSpy.mock.calls.map((c) => String(c[0]))].join(' ')).not.toContain(
      'ops@example.com',
    );
  });

  it('a bounced ops alert is logged as bounced, without the address', async () => {
    const { service, rows, recorder } = makeService();
    await service.ses({
      secret: SECRET,
      headers: {},
      body: sesEnvelope('Bounce', 'ops-msg-2', OPS_TAGS),
    });
    expect(recorder.applyProviderEvent).not.toHaveBeenCalled();
    expect([...rows.values()][0].processingStatus).toBe(WebhookProcessingStatus.PROCESSED);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join(' ');
    expect(warned).toContain('ops alert BACKUP_UNHEALTHY bounced (ops-msg-2)');
    expect(warned).not.toContain('ops@example.com');
  });

  it('a redelivered ops-alert event is a duplicate, as before', async () => {
    const { service } = makeService();
    const body = sesEnvelope('Delivery', 'ops-msg-3', OPS_TAGS);
    await service.ses({ secret: SECRET, headers: {}, body });
    const again = await service.ses({ secret: SECRET, headers: {}, body });
    expect(again.duplicate).toBe(true);
  });

  it('a customer notification event is untouched: recorder applies it, held when unknown', async () => {
    const { service, rows, recorder } = makeService();
    await service.ses({
      secret: SECRET,
      headers: {},
      body: sesEnvelope('Delivery', 'cust-msg-1', { 'ses:configuration-set': ['etg-events'] }),
    });
    expect(recorder.applyProviderEvent).toHaveBeenCalledTimes(1);
    expect([...rows.values()][0].processingStatus).toBe(
      WebhookProcessingStatus.AWAITING_CORRELATION,
    );
  });
});

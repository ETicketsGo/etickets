import { Logger } from '@nestjs/common';
import {
  OPS_ALERT_KIND_TAG,
  OPS_ALERT_TAG,
  OpsAlertService,
  maskOpsRecipient,
  type OpsAlert,
} from './ops-alert.service';
import { sesEmailTags } from '../../notifications/channels/transports/email.transport';

/**
 * A delivered ops alert leaves a trace that joins to SES: one log line per send with the kind,
 * transport, provider message id and a MASKED recipient, and SES tags on the message so its
 * delivery events can be recognised (see ops-alert-delivery-events.spec.ts).
 */

const alert: OpsAlert = {
  kind: 'BACKUP_UNHEALTHY',
  key: 'backup',
  summary: 'Backup is stale',
  facts: { ageHours: 30 },
  where: 'Admin > Ops',
};

function makeService(send: jest.Mock) {
  const config = {
    get: (k: string) =>
      k === 'OPS_ALERT_EMAILS'
        ? 'ops.team@example.com,oncall@example.org'
        : k === 'APP_ENV'
          ? 'QA'
          : undefined,
  };
  return new OpsAlertService(
    config as never,
    { name: 'ses', send } as never,
    undefined,
    () => 1_000,
  );
}

describe('ops alert message ids', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('masks a recipient to two characters and the domain', () => {
    expect(maskOpsRecipient('ops.team@example.com')).toBe('op***@example.com');
    expect(maskOpsRecipient('a@example.com')).toBe('a***@example.com');
    expect(maskOpsRecipient('not-an-address')).toBe('***');
  });

  it('logs one line per accepted send with kind, transport, message id and masked recipient', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ provider: 'ses', providerMessageId: 'ses-id-1' })
      .mockResolvedValueOnce({ provider: 'ses', providerMessageId: null });
    const result = await makeService(send).notify(alert);

    expect(result).toMatchObject({ raised: true, delivered: 2, messageIds: ['ses-id-1', null] });
    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain(
      'Ops alert BACKUP_UNHEALTHY sent via ses messageId=ses-id-1 to=op***@example.com',
    );
    expect(lines).toContain(
      'Ops alert BACKUP_UNHEALTHY sent via ses messageId=none to=on***@example.org',
    );
    const all = [...lines, ...errorSpy.mock.calls.map((c) => String(c[0]))].join(' ');
    expect(all).not.toContain('ops.team@example.com');
    expect(all).not.toContain('oncall@example.org');
  });

  it('tags each message so SES events can be recognised', async () => {
    const send = jest.fn().mockResolvedValue({ provider: 'ses', providerMessageId: 'x' });
    await makeService(send).notify(alert);
    expect(send.mock.calls[0][0].emailTags).toEqual({
      [OPS_ALERT_TAG]: 'ops-alert',
      [OPS_ALERT_KIND_TAG]: 'BACKUP_UNHEALTHY',
    });
    expect(sesEmailTags(send.mock.calls[0][0])).toEqual([
      { Name: 'etg-message', Value: 'ops-alert' },
      { Name: 'etg-ops-alert-kind', Value: 'BACKUP_UNHEALTHY' },
    ]);
  });

  it('a failed send keeps its error line and adds kind and messageId=null', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(new Error('SES said no to ops.team@example.com'))
      .mockResolvedValueOnce({ provider: 'ses', providerMessageId: 'ses-id-2' });
    const result = await makeService(send).notify(alert);
    expect(result).toMatchObject({ delivered: 1, messageIds: ['ses-id-2'] });
    const failure = errorSpy.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.startsWith('Ops alert email could not be sent (ses)'));
    expect(failure).toContain('kind=BACKUP_UNHEALTHY messageId=null to=op***@example.com');
    expect(failure).not.toContain('ops.team@example.com');
  });

  it('SES tags outside SES character rules are dropped, and none means no EmailTags', () => {
    expect(
      sesEmailTags({ emailTags: { 'ok-name': 'ok_value', 'bad name': 'x', y: 'a@b' } }),
    ).toEqual([{ Name: 'ok-name', Value: 'ok_value' }]);
    expect(sesEmailTags({ emailTags: null })).toBeNull();
    expect(sesEmailTags({})).toBeNull();
  });
});

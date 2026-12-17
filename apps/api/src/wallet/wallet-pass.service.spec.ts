import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import forge from 'node-forge';
import { WalletPassService } from './wallet-pass.service';
import { WalletConfigService } from './wallet-config.service';
import { AppleWalletAdapter } from './provider/apple-wallet.adapter';
import { GoogleWalletAdapter } from './provider/google-wallet.adapter';
import { TicketsService } from '../tickets/tickets.service';
import { GuestBookingService } from '../bookings/guest-booking.service';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../common/decorators';

/*
  TEST-ONLY key material, generated fresh in this file. Nothing here resembles a real Apple
  or Google credential; the "WWDR" and "Pass Type ID" certificates are throwaway self-made ones.
*/
function makeCert(
  cn: string,
  issuer?: { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey },
) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000 * 30);
  const subject = [{ name: 'commonName', value: cn }];
  cert.setSubject(subject);
  cert.setIssuer(issuer ? issuer.cert.subject.attributes : subject);
  cert.sign(issuer ? issuer.key : keys.privateKey, forge.md.sha256.create());
  return {
    cert,
    key: keys.privateKey,
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}
const wwdr = makeCert('TEST-ONLY WWDR');
const signer = makeCert('TEST-ONLY Pass Type ID', { cert: wwdr.cert, key: wwdr.key });
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const GOOGLE_KEY_PEM = google.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const USER: RequestUser = {
  id: 'u1',
  email: 'c@e.test',
  fullName: 'C',
  roles: ['CUSTOMER'] as never,
};

const activeTicket = {
  id: 'tk1',
  serial: 'S-1',
  status: 'ACTIVE',
  holderName: 'Ada',
  ticketType: 'General',
  event: { title: 'Night Show', slug: 'night' },
  startsAt: new Date('2031-01-05T04:00:00Z'),
  timezone: 'America/Los_Angeles',
  qrToken: 'signed-qr-token',
  seatLabel: 'Orchestra A1',
  venueName: 'The Hall',
  bookingRef: 'ETG-1',
};

const FULL_ENV: Record<string, string> = {
  APPLE_PASS_TYPE_ID: 'pass.com.eticketsgo.ticket',
  APPLE_TEAM_ID: 'TEAM123456',
  APPLE_PASS_CERT_PEM: signer.certPem.replace(/\n/g, '\\n'),
  APPLE_PASS_KEY_PEM: signer.keyPem.replace(/\n/g, '\\n'),
  APPLE_WWDR_CERT_PEM: wwdr.certPem,
  GOOGLE_WALLET_ISSUER_ID: '3388000000000000000',
  GOOGLE_WALLET_SERVICE_ACCOUNT_EMAIL: 'wallet@test-project.iam.gserviceaccount.com',
  GOOGLE_WALLET_PRIVATE_KEY: GOOGLE_KEY_PEM.replace(/\n/g, '\\n'),
};

function build(env: Record<string, string>, ticket: unknown = activeTicket) {
  const walletConfig = new WalletConfigService({ get: (k: string) => env[k] } as never);
  const tickets = { getForUser: jest.fn().mockResolvedValue(ticket) } as unknown as TicketsService;
  const guests = {
    ticketForAccessToken: jest.fn().mockResolvedValue(ticket),
  } as unknown as GuestBookingService;
  const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const svc = new WalletPassService(
    tickets,
    guests,
    walletConfig,
    new AppleWalletAdapter(walletConfig),
    new GoogleWalletAdapter(walletConfig),
    audit,
  );
  return { svc, tickets, guests, audit };
}

/** Minimal zip reader (central directory) so the test needs no zip library. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString();
    const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nlen + elen + clen;
  }
  return out;
}

describe('WalletConfigService (not configured -> hidden)', () => {
  it('reports both providers unavailable with no env', () => {
    const { svc } = build({});
    expect(svc.providersStatus().providers).toEqual([
      { provider: 'apple', status: 'unavailable' },
      { provider: 'google', status: 'unavailable' },
    ]);
  });

  it('stays unavailable when only part of the credentials is present', () => {
    const { svc } = build({
      APPLE_PASS_TYPE_ID: 'pass.x',
      APPLE_TEAM_ID: 'T',
      GOOGLE_WALLET_ISSUER_ID: '1',
    });
    expect(svc.providersStatus().providers.every((p) => p.status === 'unavailable')).toBe(true);
  });

  it('is configured with every value, and the public status carries no ids or secrets', () => {
    const { svc } = build(FULL_ENV);
    const status = svc.providersStatus();
    expect(status.providers.every((p) => p.status === 'configured')).toBe(true);
    const json = JSON.stringify(status);
    expect(json).not.toMatch(/PRIVATE KEY|TEAM123456|3388000000000000000|pass\.com/);
  });
});

describe('Apple Wallet .pkpass', () => {
  it('is a valid zip with pass.json, a correct manifest.json and a signature', async () => {
    const { svc } = build(FULL_ENV);
    const buf = await svc.applePassForUser(USER, 'tk1');
    const files = unzip(buf);

    const manifest = JSON.parse(files.get('manifest.json')!.toString()) as Record<string, string>;
    for (const [name, sha1] of Object.entries(manifest)) {
      expect(files.has(name)).toBe(true);
      expect(createHash('sha1').update(files.get(name)!).digest('hex')).toBe(sha1);
    }
    expect(Object.keys(manifest)).toEqual(expect.arrayContaining(['pass.json', 'icon.png']));

    const pass = JSON.parse(files.get('pass.json')!.toString());
    expect(pass).toMatchObject({
      passTypeIdentifier: 'pass.com.eticketsgo.ticket',
      teamIdentifier: 'TEAM123456',
      serialNumber: 'tk1',
    });
    // The barcode is the ticket's own QR payload, not a new token.
    const barcodes = pass.barcodes ?? [pass.barcode];
    expect(barcodes[0]).toMatchObject({ message: 'signed-qr-token', format: 'PKBarcodeFormatQR' });
    const fields = JSON.stringify(pass.eventTicket);
    expect(fields).toContain('Night Show');
    expect(fields).toContain('The Hall');
    expect(fields).toContain('Orchestra A1');
    expect(fields).toContain('General');
    // 2031-01-05T04:00Z is 8:00 PM the evening before in Los Angeles: the venue's clock.
    expect(fields).toMatch(/Jan 4, 2031.*8:00 PM PST/);
    // No contact details on the pass.
    expect(JSON.stringify(pass)).not.toMatch(/c@e\.test|@/);

    // The signature is detached PKCS#7 over the manifest, by the signer certificate.
    const sig = files.get('signature')!;
    const p7 = forge.pkcs7.messageFromAsn1(
      forge.asn1.fromDer(forge.util.createBuffer(sig.toString('binary'))),
    ) as forge.pkcs7.PkcsSignedData & {
      rawCapture: { digestAlgorithm: string; authenticatedAttributes: forge.asn1.Asn1[] };
    };
    expect(p7.certificates.length).toBeGreaterThanOrEqual(1);
    // The signed attributes carry the digest of manifest.json (SHA-1 or SHA-256).
    const manifestBytes = files.get('manifest.json')!;
    const digests = ['sha1', 'sha256'].map((a) => createHash(a).update(manifestBytes).digest());
    expect(digests.some((d) => sig.includes(d))).toBe(true);
    const subjects = p7.certificates.map((c) => c.subject.getField('CN').value);
    expect(subjects).toContain('TEST-ONLY Pass Type ID');
  });

  it('is not issued when Apple is not configured', async () => {
    const { svc, audit } = build({});
    await expect(svc.applePassForUser(USER, 'tk1')).rejects.toMatchObject({ status: 404 });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'WALLET_PASS_GENERATE' }),
    );
  });
});

describe('Google Wallet save link', () => {
  it('is a JWT that verifies with the public key and carries the ticket fields', async () => {
    const { svc } = build(FULL_ENV);
    const { saveUrl } = await svc.googleLinkForUser(USER, 'tk1');
    expect(saveUrl.startsWith('https://pay.google.com/gp/v/save/')).toBe(true);
    const jwt = saveUrl.replace('https://pay.google.com/gp/v/save/', '');
    const [h, c, s] = jwt.split('.');
    const ok = createVerify('RSA-SHA256')
      .update(`${h}.${c}`)
      .verify(google.publicKey, Buffer.from(s, 'base64url'));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
    expect(claims).toMatchObject({
      iss: 'wallet@test-project.iam.gserviceaccount.com',
      aud: 'google',
      typ: 'savetowallet',
    });
    const obj = claims.payload.eventTicketObjects[0];
    const cls = claims.payload.eventTicketClasses[0];
    expect(obj.id).toBe('3388000000000000000.ticket_tk1');
    expect(obj.classId).toBe(cls.id);
    expect(obj).toMatchObject({
      state: 'ACTIVE',
      ticketHolderName: 'Ada',
      barcode: { type: 'QR_CODE', value: 'signed-qr-token' },
      seatInfo: { seat: { defaultValue: { value: 'Orchestra A1' } } },
    });
    expect(cls).toMatchObject({ eventName: { defaultValue: { value: 'Night Show' } } });
    expect(cls.dateTime.start).toBe('2031-01-05T04:00:00.000Z');
    expect(JSON.stringify(claims)).not.toMatch(/c@e\.test/);
  });

  it('is not issued when Google is not configured', async () => {
    const { svc } = build({});
    await expect(svc.googleLinkForUser(USER, 'tk1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('authorization and eligibility', () => {
  it('refuses a non-owner: the ticket service rejection propagates and nothing is issued', async () => {
    const { svc, tickets } = build(FULL_ENV);
    (tickets.getForUser as jest.Mock).mockRejectedValue(new Error('forbidden'));
    await expect(svc.applePassForUser(USER, 'tk1')).rejects.toThrow('forbidden');
    await expect(svc.googleLinkForUser(USER, 'tk1')).rejects.toThrow('forbidden');
  });

  it.each(['REFUNDED', 'CANCELLED', 'CHECKED_IN', 'VOID'])(
    'refuses a %s ticket',
    async (status) => {
      const { svc } = build(FULL_ENV, { ...activeTicket, status });
      await expect(svc.applePassForUser(USER, 'tk1')).rejects.toMatchObject({ status: 409 });
      await expect(svc.googleLinkForUser(USER, 'tk1')).rejects.toMatchObject({ status: 409 });
    },
  );

  it('refuses a ticket transferred away (no gate code for this caller)', async () => {
    const { svc } = build(FULL_ENV, { ...activeTicket, qrToken: null, vendorBarcode: null });
    await expect(svc.googleLinkForUser(USER, 'tk1')).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a ticket for a cancelled show, even with a code in hand', async () => {
    const { svc } = build(FULL_ENV, { ...activeTicket, showCancellation: { scope: 'SHOW' } });
    await expect(svc.googleLinkForUser(USER, 'tk1')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/cancelled/),
    });
  });

  it('a guest is authorized by the access link, and a bad link issues nothing', async () => {
    const { svc, guests } = build(FULL_ENV);
    await expect(svc.googleLinkForGuest('tok', 'tk1')).resolves.toHaveProperty('saveUrl');
    expect(guests.ticketForAccessToken).toHaveBeenCalledWith('tok', 'tk1');
    (guests.ticketForAccessToken as jest.Mock).mockRejectedValue(new Error('404'));
    await expect(svc.applePassForGuest('bad', 'tk1')).rejects.toThrow('404');
  });
});

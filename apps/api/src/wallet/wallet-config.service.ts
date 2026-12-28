import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  resolveWalletProviderStatus,
  type WalletPassMode,
  type WalletProvider,
  type WalletProviderStatus,
} from '@eticketsgo/shared-types';

/** Resolved, non-secret configuration for one wallet provider. */
export interface ResolvedWalletConfig {
  provider: WalletProvider;
  status: WalletProviderStatus;
  mode: WalletPassMode;
  /** Non-secret provider identifiers used to build a pass. */
  ids: Record<string, string>;
}

/** Apple signing material. Read only by the Apple adapter; never logged or returned. */
export interface AppleSigningMaterial {
  signerCert: string;
  signerKey: string;
  signerKeyPassphrase?: string;
  wwdr: string;
}

/** Google service-account signing material. Read only by the Google adapter. */
export interface GoogleSigningMaterial {
  serviceAccountEmail: string;
  privateKey: string;
}

/**
 * Wallet provider configuration from the environment.
 *
 * A provider is `configured` only when EVERY required value is present; with any missing it is
 * `unavailable` and the pass endpoints refuse (the clients hide their button). There is no flag
 * to forget: adding the credentials is what turns the feature on.
 *
 * `publicStatus()` is the only thing that leaves the API, and it carries no ids or secrets.
 */
@Injectable()
export class WalletConfigService {
  constructor(private readonly config: ConfigService) {}

  /** PEM values often arrive from env stores with literal "\n"; restore the line breaks. */
  private pem(key: string): string {
    return (this.config.get<string>(key) ?? '').replace(/\\n/g, '\n').trim();
  }
  private text(key: string): string {
    return (this.config.get<string>(key) ?? '').trim();
  }

  appleSigning(): AppleSigningMaterial | null {
    const signerCert = this.pem('APPLE_PASS_CERT_PEM');
    const signerKey = this.pem('APPLE_PASS_KEY_PEM');
    const wwdr = this.pem('APPLE_WWDR_CERT_PEM');
    if (!signerCert || !signerKey || !wwdr) return null;
    const passphrase = this.text('APPLE_PASS_KEY_PASSPHRASE');
    return {
      signerCert,
      signerKey,
      wwdr,
      ...(passphrase ? { signerKeyPassphrase: passphrase } : {}),
    };
  }

  googleSigning(): GoogleSigningMaterial | null {
    const privateKey = this.pem('GOOGLE_WALLET_PRIVATE_KEY');
    const serviceAccountEmail = this.text('GOOGLE_WALLET_SERVICE_ACCOUNT_EMAIL');
    if (!privateKey || !serviceAccountEmail) return null;
    return { serviceAccountEmail, privateKey };
  }

  apple(): ResolvedWalletConfig {
    const passTypeId = this.text('APPLE_PASS_TYPE_ID');
    const teamId = this.text('APPLE_TEAM_ID');
    return {
      provider: 'apple',
      status: resolveWalletProviderStatus({
        enabled: true,
        mode: 'production',
        requiredPresent: !!passTypeId && !!teamId,
        hasSigningMaterial: this.appleSigning() !== null,
      }),
      mode: 'production',
      ids: { passTypeIdentifier: passTypeId, teamIdentifier: teamId },
    };
  }

  google(): ResolvedWalletConfig {
    const issuerId = this.text('GOOGLE_WALLET_ISSUER_ID');
    return {
      provider: 'google',
      status: resolveWalletProviderStatus({
        enabled: true,
        mode: 'production',
        requiredPresent: !!issuerId,
        hasSigningMaterial: this.googleSigning() !== null,
      }),
      mode: 'production',
      ids: { issuerId },
    };
  }

  forProvider(provider: WalletProvider): ResolvedWalletConfig {
    return provider === 'apple' ? this.apple() : this.google();
  }

  /** Non-secret public view (provider + status only). Never returns ids or secrets. */
  publicStatus(): { provider: WalletProvider; status: WalletProviderStatus }[] {
    return [this.apple(), this.google()].map((c) => ({ provider: c.provider, status: c.status }));
  }
}

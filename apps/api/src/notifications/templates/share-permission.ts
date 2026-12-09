import { t, type Locale } from '@eticketsgo/i18n';

/**
 * The kind of access a share gives, in the reader's words. The raw code ("view") used to go
 * straight into the sentence, so a French reader got "Un acces view a un billet".
 */
export function sharePermission(locale: Locale, code: string): string {
  const upper = code.trim().toUpperCase();
  const known = upper === 'VIEW' || upper === 'GUEST' || upper === 'TRANSFER';
  return t(locale, `emails.sharePermission.${known ? upper : 'VIEW'}`);
}

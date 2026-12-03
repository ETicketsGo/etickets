# Notification receipt privacy: keyed fingerprints and receipt retention

Status: implemented and QA-validated. **Not on production.** The retention periods below are proposals, not legally approved. Counsel questions are at the end.

## 1. What a delivery receipt holds

Receipts are the `WebhookEvent` rows whose `provider` starts with `notification:` (SES, Twilio, MSG91 status callbacks, and Twilio inbound STOP/START/HELP). Each row stores:

| Field                                                               | Personal data?                                                    | Needed for                                                             |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `state`, `providerStatus`, `failureCode`, sanitised `failureReason` | no                                                                | diagnostics (days)                                                     |
| `providerMessageId`                                                 | no (provider id)                                                  | matching to `NotificationDelivery`, billing disputes with the provider |
| `occurredAt`, `createdAt`                                           | no                                                                | diagnostics; possibly regulatory (CERT-In / DPDP logs)                 |
| `suppressionReason`                                                 | no                                                                | evidence for a blocked recipient                                       |
| `destinationRef.mask`                                               | **yes**: last 4 digits, or the first 2 characters plus the domain | support only                                                           |
| `destinationRef.hashes`                                             | **yes, pseudonymous**                                             | applying STOP/START and bounces to the suppression list                |
| `kind`/`optOutType` (inbound)                                       | with the hash, **consent evidence**                               | TCPA opt-out proof                                                     |

No raw email address, phone number, IP address or message body is stored. A read-only check of production confirms this.

The weakness is that the hash was plain `sha256("channel:normalized")`. Combined with a mask that shows the last 4 digits, a phone number can be recovered by guessing about a million candidates. The same hash keys `SuppressedDestination`, `OrganizerSuppression`, `CommunicationConsent.subjectHash` and `CampaignRecipient.emailHash`.

## 2. Keyed fingerprints (HMAC-SHA256)

The new form is `keyed = "k1:" + hex(HMAC-SHA256(KEY, legacyHex))`. It is computed in `recipient-fingerprint.ts` in Node, and in SQL using the RFC 2104 definition with `sha256()`, so no pgcrypto extension is needed. The two padded keys are passed as bound parameters, never as statement text. The tests prove the Node and SQL results are identical.

- **Why HMAC the old hash rather than the address:** existing rows only hold the old hash, so they can be converted without anyone's address. Any reader can also derive both forms: an address gives the old hash, and the old hash gives the keyed one. Without the key, a guess cannot be checked.
- **Reads match both forms** whenever a key is set. This covers suppression checks, STOP/START, consent, the organizer do-not-mail list, campaign audiences, analytics and account deletion.
- **Writes** follow `RECIPIENT_FINGERPRINT_WRITE`, which is `legacy` (the default) or `keyed`. Setting `keyed` without a key refuses to boot, so Railway keeps the previous deployment running.
- **No twins:** suppression and organizer-suppression inserts first look for an existing row in either form, so an old receipt replayed after the switch cannot create a duplicate. Campaign materialisation skips anyone already added under the other form.

### Rekey: one-time conversion

`rekey-recipient-fingerprints.ts` converts five places to the keyed form: the four tables above, plus `destinationRef.hashes` inside receipts.

- It runs as `SEED_OPERATION=rekey-fingerprints`, or by `node` from the API image.
- It is a dry run unless `RECIPIENT_FINGERPRINT_REKEY_APPLY=true` is set.
- The four tables convert in one transaction.
- A row whose keyed twin already exists is counted as a conflict and left untouched. It still matches.
- Receipts that are RECEIVED or PROCESSING are left for the next run.
- It is idempotent and prints counts only.

### Key management

- **Generation:** 32 random bytes, generated locally, never printed. The value goes to the owner's secrets folder (`OneDrive - DeepTrics LLC/Products`) and to the Railway variable `RECIPIENT_FINGERPRINT_KEY` on **api and worker**. db-seed also needs it only if it runs the rekey.
- **Do not remove the key once rows are converted:** keyed rows could no longer be matched, so suppressed recipients would be messaged.
- **Rotation:** the `k2:` prefix is reserved for a future rotation, which would be its own change.

## 3. Receipt retention

`ReceiptRetentionService` runs in the worker's daily `prune-tokens` job, after the authentication-record retention. Its switches are separate from `RETENTION_PURGE_ENABLED`.

| Rule      | Applies to           | Default period | Action                                                    | Switch (default off)                                              |
| --------- | -------------------- | -------------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| Matched   | PROCESSED or IGNORED | 30 days        | remove `destinationRef` and stamp `destinationRedactedAt` | `NOTIFICATION_RECEIPT_REDACTION_ENABLED`                          |
| Unmatched | DEAD_LETTER          | 7 days         | same                                                      | same switch                                                       |
| Delete    | any settled receipt  | 365 days       | delete the row                                            | `NOTIFICATION_RECEIPT_DELETE_ENABLED` (stays off pending counsel) |

The periods can be changed with `NOTIFICATION_RECEIPT_MATCHED_REDACT_DAYS`, `_UNMATCHED_REDACT_DAYS`, `_DELETE_DAYS` and `_RETENTION_BATCH`. The delete period can never be shorter than the matched-redaction period.

**Never touched, held until counsel confirms:**

- Twilio inbound STOP, START and HELP rows.
- Any receipt carrying a `suppressionReason`, such as a bounce, complaint or carrier opt-out.
- RECEIVED, PROCESSING, AWAITING_CORRELATION and FAILED rows.

The durable records are not in scope and are never deleted: `SuppressedDestination`, `OrganizerSuppression`, `CommunicationConsent`, `MarketingConsent` and `NotificationDelivery`.

**Report:** counts per rule per provider, plus excluded counts. It never contains a hash, mask or address.

## 4. Regulatory position (not legal advice)

| Source                                                    | What it says                                                                                                                                                                                                                   | Effect here                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| CERT-In Directions 70B, 28 Apr 2022, in force 27 Jun 2022 | Enable logs of all ICT systems and keep them securely for a rolling 180 days within Indian jurisdiction. CERT-In's FAQ indicates logs may be kept outside India if they can be produced to CERT-In in reasonable time.         | Supports keeping receipt **rows**, without recipient identifiers, for at least 180 days. Redacting `destinationRef` keeps the event log. |
| DPDP Rules 2025 (G.S.R. 846(E), 13 Nov 2025), Rule 8(3)   | Keep personal data, traffic data and processing logs for at least one year for Seventh Schedule purposes, then erase unless other law requires otherwise. Rule 8 commences 18 months after publication, about **13 May 2027**. | The 365-day delete proposal is compatible. Whether the year must include the identifiers is for counsel.                                 |
| US TCPA, 47 CFR 64.1200(a)(10), April 2025                | Honour opt-out by any reasonable means within 10 business days. No recordkeeping mandate. The four-year federal limitation period (28 USC 1658) makes STOP evidence worth keeping.                                             | Inbound STOP/START/HELP excluded from every rule. Suggested 4-year retention as a **recommendation**.                                    |
| CAN-SPAM                                                  | No retention mandate.                                                                                                                                                                                                          | None.                                                                                                                                    |

## 5. Rollout and rollback (each production step needs approval)

1. Merge, then deploy api and worker. Behaviour is identical to today because no key is set yet. Watch the next 00:00 UTC run log `notification receipt retention` with a dry-run report.
2. Generate the key, store it in the secrets file, and set it on api and worker with skipDeploys. Then redeploy-same. From here both forms are read and the old form is still written.
3. Take a pre-deploy backup with a restore drill. Run the rekey as a dry run, check the counts, then apply. Re-check the money/integrity fingerprints and the suppression lookups.
4. Set `RECIPIENT_FINGERPRINT_WRITE=keyed` and redeploy-same. Run the rekey again to convert any stragglers.
5. After counsel signs off on the periods, set `NOTIFICATION_RECEIPT_REDACTION_ENABLED=true` on the worker. Leave deletion off until counsel answers.

Rollback by stage:

| After step | How to roll back                                                                                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1          | Redeploy the previous image.                                                                                                                                                                                                     |
| 2          | Delete the key variable and redeploy. No row has changed.                                                                                                                                                                        |
| 3 or 4     | Set `RECIPIENT_FINGERPRINT_WRITE=legacy` and **keep the key**. Every read still matches. Do NOT roll the image back below this change. If that is ever unavoidable, restore the four fingerprint columns from the step-3 backup. |
| 5          | Unset the switch. Redaction itself is irreversible, but only the recipient link is removed and the backups keep the earlier state for their retention period.                                                                    |

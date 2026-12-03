-- Organizer notices for the manual payout ledger: a settlement is ready (raised by the
-- organizer or by the settlement run), and it was recorded as paid with the bank reference.
-- Additive. Code older than this cannot read rows of these types (see LATE_PAYMENT_UPDATE).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PAYOUT_READY';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PAYOUT_PAID';

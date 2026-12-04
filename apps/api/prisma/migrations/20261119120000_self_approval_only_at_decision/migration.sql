-- Self-approval is recorded only at the decision it describes (follow-up to 20261118120000).
--
-- The first version accepted a self-approval flag set at any point while a policy waited, and on
-- INSERT. No screen or API did either, but the database is the last line, so it now says exactly:
--   - nothing is CREATED marked self-approved (either flag);
--   - "selfApproved" becomes true only in the update where a PENDING policy becomes ACTIVE and its
--     approver is its creator, and is never cleared;
--   - "deactivationSelfApproved" becomes true only in the update where a live policy becomes
--     INACTIVE, outside the emergency path, by the person who requested the switch-off.
-- WHO may self-approve (an active SUPER_ADMIN) stays an application decision, made from the
-- database at approval time (self-approval.ts).
--
-- Function only: no table or data change. Existing rows already satisfy it (their flags are only
-- ever set by that transition). Rolling back the application is unaffected; rolling this back is
-- re-running the function from 20261118120000.

CREATE OR REPLACE FUNCTION "platform_fee_policy_guard"() RETURNS trigger AS $$
DECLARE
  old_status text;
  new_status text := NEW."status"::text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A self-approval is a DECISION on an existing policy; nothing is created already carrying one.
    IF NEW."selfApproved" OR NEW."deactivationSelfApproved" THEN
      RAISE EXCEPTION 'PlatformFeePolicy cannot be created marked self-approved'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF new_status <> 'PENDING_APPROVAL'
       AND (NEW."approvedByUserId" IS NULL OR NEW."approvedByUserId" = NEW."createdByUserId") THEN
      RAISE EXCEPTION 'PlatformFeePolicy must be created PENDING_APPROVAL (got %)', new_status
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  old_status := OLD."status"::text;

  IF NEW."scope" IS DISTINCT FROM OLD."scope"
     OR NEW."eventId" IS DISTINCT FROM OLD."eventId"
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."feeMinor" IS DISTINCT FROM OLD."feeMinor"
     OR NEW."percentBps" IS DISTINCT FROM OLD."percentBps"
     OR NEW."minFeeMinor" IS DISTINCT FROM OLD."minFeeMinor"
     OR NEW."maxFeeMinor" IS DISTINCT FROM OLD."maxFeeMinor"
     OR NEW."currency" IS DISTINCT FROM OLD."currency"
     OR NEW."endsAt" IS DISTINCT FROM OLD."endsAt"
     OR NEW."maxOrders" IS DISTINCT FROM OLD."maxOrders"
     OR NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId"
     OR NEW."reason" IS DISTINCT FROM OLD."reason" THEN
    RAISE EXCEPTION 'PlatformFeePolicy % terms cannot change', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."startsAt" IS DISTINCT FROM OLD."startsAt" AND old_status <> 'PENDING_APPROVAL' THEN
    RAISE EXCEPTION 'PlatformFeePolicy % start can only move while it waits for approval', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- A self-approval is recorded only AT the decision it describes, and never rewritten afterwards:
  -- the policy's approval by its own creator (pending -> active), or the switch-off of a policy by
  -- the person who asked for it (live -> inactive, not the emergency path).
  IF NEW."selfApproved" IS DISTINCT FROM OLD."selfApproved"
     AND NOT (NEW."selfApproved"
              AND old_status = 'PENDING_APPROVAL' AND new_status = 'ACTIVE'
              AND NEW."approvedByUserId" IS NOT NULL
              AND NEW."approvedByUserId" = NEW."createdByUserId") THEN
    RAISE EXCEPTION 'PlatformFeePolicy % self-approval is set only when its creator approves it', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."deactivationSelfApproved" IS DISTINCT FROM OLD."deactivationSelfApproved"
     AND NOT (NEW."deactivationSelfApproved"
              AND old_status <> 'INACTIVE' AND new_status = 'INACTIVE'
              AND NOT NEW."emergencyDeactivation"
              AND NEW."deactivatedByUserId" IS NOT NULL
              AND NEW."deactivatedByUserId" = NEW."deactivationRequestedByUserId") THEN
    RAISE EXCEPTION 'PlatformFeePolicy % switch-off self-approval is set only when its requester switches it off', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."approvedByUserId" IS NOT NULL
     AND NEW."approvedByUserId" IS DISTINCT FROM OLD."approvedByUserId" THEN
    RAISE EXCEPTION 'PlatformFeePolicy % approver cannot change', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF new_status <> old_status THEN
    IF old_status IN ('INACTIVE', 'REJECTED', 'WITHDRAWN') THEN
      RAISE EXCEPTION 'PlatformFeePolicy % is % and final', OLD."id", old_status
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF old_status = 'PENDING_APPROVAL' AND new_status NOT IN ('ACTIVE', 'REJECTED', 'WITHDRAWN') THEN
      RAISE EXCEPTION 'PlatformFeePolicy % waiting for approval cannot become %', OLD."id", new_status
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF new_status IN ('PENDING_APPROVAL', 'REJECTED', 'WITHDRAWN') AND old_status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'PlatformFeePolicy % cannot become %', OLD."id", new_status
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF new_status = 'ACTIVE' AND old_status = 'PENDING_APPROVAL'
       AND (NEW."approvedByUserId" IS NULL
            OR (NEW."approvedByUserId" = NEW."createdByUserId" AND NOT NEW."selfApproved")) THEN
      RAISE EXCEPTION 'PlatformFeePolicy % needs an approver other than its creator', OLD."id"
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF new_status = 'INACTIVE'
       AND (NEW."deactivatedByUserId" IS NULL
            OR (NOT NEW."emergencyDeactivation"
                AND (NEW."deactivationRequestedByUserId" IS NULL
                     OR (NEW."deactivationRequestedByUserId" = NEW."deactivatedByUserId"
                         AND NOT NEW."deactivationSelfApproved")))) THEN
      RAISE EXCEPTION 'PlatformFeePolicy % can only be switched off by an approved request or the emergency path', OLD."id"
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Super Admin self-approval of platform fee policies (owner decision, 2026-11-18).
--
-- The guard refused any policy approved by its own creator, and any switch-off approved by the
-- person who asked for it. A Super Admin may now do both for their OWN configuration change,
-- with a fresh second factor, an explicit confirmation and a written reason; everybody else
-- still needs a second person. The application decides WHO may (an active SUPER_ADMIN, read
-- from the database at the moment of approval); the database requires that it is RECORDED:
-- approver = creator is accepted only when "selfApproved" is set in the same update, and a
-- self-approval cannot be set or cleared after the decision.
--
-- Additive: two NOT NULL DEFAULT false columns (no rewrite of existing rows' meaning: every
-- existing approval was by a second person) and a replaced trigger function. Rolling back the
-- application code is safe: older code never sets the flags, so it behaves exactly as before.

-- AlterTable
ALTER TABLE "PlatformFeePolicy" ADD COLUMN "selfApproved" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "deactivationSelfApproved" BOOLEAN NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION "platform_fee_policy_guard"() RETURNS trigger AS $$
DECLARE
  old_status text;
  new_status text := NEW."status"::text;
BEGIN
  IF TG_OP = 'INSERT' THEN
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
  -- A self-approval is recorded at the decision and never rewritten afterwards.
  IF NEW."selfApproved" IS DISTINCT FROM OLD."selfApproved" AND old_status <> 'PENDING_APPROVAL' THEN
    RAISE EXCEPTION 'PlatformFeePolicy % self-approval cannot change after the decision', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."deactivationSelfApproved" IS DISTINCT FROM OLD."deactivationSelfApproved"
     AND (old_status = 'INACTIVE' OR new_status <> 'INACTIVE') THEN
    RAISE EXCEPTION 'PlatformFeePolicy % switch-off self-approval is set only when it is switched off', OLD."id"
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

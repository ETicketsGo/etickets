-- Mobile app version management. Additive: one new table, no existing row changes. No rows means
-- the app shows no update prompt at all.
CREATE TABLE "AppVersionConfig" (
    "platform" TEXT NOT NULL,
    "latestVersion" TEXT NOT NULL,
    "minimumSupportedVersion" TEXT NOT NULL,
    "confirmedLatestVersion" TEXT,
    "storeUrl" TEXT NOT NULL,
    "mandatoryEnabled" BOOLEAN NOT NULL DEFAULT false,
    "message" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppVersionConfig_pkey" PRIMARY KEY ("platform")
);

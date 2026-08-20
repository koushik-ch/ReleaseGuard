-- Step 7: immutable Jenkins-confirmed traffic evidence. ReleaseGuard records
-- gateway acknowledgements but never performs the traffic mutation itself.

CREATE TYPE "DeploymentAction" AS ENUM (
  'CANARY_STARTED',
  'PROMOTION_CONFIRMED',
  'ROLLBACK_CONFIRMED'
);

CREATE TABLE "deployment_events" (
    "id" UUID NOT NULL,
    "release_id" UUID NOT NULL,
    "action" "DeploymentAction" NOT NULL,
    "expected_generation" INTEGER NOT NULL,
    "confirmed_generation" INTEGER NOT NULL,
    "candidate_version" TEXT NOT NULL,
    "stable_percentage" INTEGER NOT NULL,
    "canary_percentage" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deployment_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "deployment_events_release_action_generation_key"
  ON "deployment_events"("release_id", "action", "confirmed_generation");
CREATE INDEX "deployment_events_release_created_at_idx"
  ON "deployment_events"("release_id", "created_at");

ALTER TABLE "deployment_events"
  ADD CONSTRAINT "deployment_events_release_id_fkey"
  FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

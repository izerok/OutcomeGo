-- specs/020-统筹群模式: coordinated groups beside the existing relay groups.
-- Existing channels default to relay, so their behaviour and data are unchanged.
CREATE TYPE "outcomego_group_mode" AS ENUM ('relay', 'coordinated');

ALTER TABLE "outcomego_channel"
    ADD COLUMN "groupMode" "outcomego_group_mode" NOT NULL DEFAULT 'relay',
    ADD COLUMN "coordinatorBotId" UUID,
    ADD COLUMN "wakePolicy" TEXT NOT NULL DEFAULT 'chief_first',
    ADD COLUMN "coordinationMemory" TEXT NOT NULL DEFAULT '';

CREATE TABLE "outcomego_group_goal" (
    "id" UUID NOT NULL,
    "channelId" UUID NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "criteria" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'drafting',
    "stages" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "outcomego_group_goal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outcomego_group_goal_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "outcomego_channel"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "outcomego_group_goal_channelId_key" ON "outcomego_group_goal"("channelId");

ALTER TABLE "outcomego_group_task"
    ADD COLUMN "evidence" TEXT,
    ADD COLUMN "summaryWokenAt" TIMESTAMPTZ(3);

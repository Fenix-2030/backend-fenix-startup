-- SCRUM-17: modelos Match y MatchTeam (partidos amistosos, match-path).
-- Aditiva y reversible: up = CREATE TABLE x2 + 4 índices + 4 FKs; down = DROP
-- en orden inverso (match_teams antes que matches; los índices caen con sus
-- tablas y las FKs se dropean junto a las tablas que las poseen).
-- Sin backfill (tablas nuevas). Sin CHECK a nivel DB: `endAt > startAt` se
-- valida en app (documentado en SCRUM-17). Cancelación = soft (status).
-- FKs venueId/ownerId: ON DELETE RESTRICT (Venue y User usan soft-delete).

-- CreateTable
CREATE TABLE "matches" (
    "id" TEXT NOT NULL,
    "sport" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'propuesto',
    "ownerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match_teams" (
    "matchId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,

    CONSTRAINT "match_teams_pkey" PRIMARY KEY ("matchId","teamId")
);

-- CreateIndex
CREATE INDEX "matches_venueId_idx" ON "matches"("venueId");

-- CreateIndex
CREATE INDEX "matches_ownerId_idx" ON "matches"("ownerId");

-- CreateIndex
CREATE INDEX "matches_startAt_idx" ON "matches"("startAt");

-- CreateIndex
CREATE INDEX "match_teams_teamId_idx" ON "match_teams"("teamId");

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_teams" ADD CONSTRAINT "match_teams_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_teams" ADD CONSTRAINT "match_teams_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Coordinator codes become single use: the first account to redeem one takes it.
ALTER TABLE "AccessCode" ADD COLUMN "usedAt" TIMESTAMP(3);
ALTER TABLE "AccessCode" ADD COLUMN "usedByClerkUserId" TEXT;

-- Coordinator codes someone already joined with count as used, by the first coordinator who joined
-- the trip after the code was issued, so a code already handed out can't let anyone else in.
UPDATE "AccessCode" c
SET "usedAt" = m."createdAt", "usedByClerkUserId" = m."clerkUserId"
FROM (
  SELECT DISTINCT ON (c2."id") c2."id" AS "codeId", tm."createdAt", tm."clerkUserId"
  FROM "AccessCode" c2
  JOIN "TripMembership" tm
    ON tm."tripId" = c2."tripId" AND tm."role" = 'MONITOR' AND tm."createdAt" >= c2."createdAt"
  WHERE c2."role" = 'MONITOR'
  ORDER BY c2."id", tm."createdAt" ASC
) m
WHERE c."id" = m."codeId";

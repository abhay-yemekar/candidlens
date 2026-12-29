-- The readable tokens of share, candidate report and portal links go.
--
-- Since 0014 only their hash is used. The `token` column stayed for the
-- version that was live while 0014 ran, with a trigger that hashed what it
-- wrote. The column's unique index goes with it.
DROP TRIGGER share_links_token_hash ON "share_links";
--> statement-breakpoint
DROP TRIGGER candidate_report_links_token_hash ON "candidate_report_links";
--> statement-breakpoint
DROP TRIGGER portal_links_token_hash ON "portal_links";
--> statement-breakpoint
DROP FUNCTION link_token_hash();
--> statement-breakpoint
ALTER TABLE "share_links" DROP COLUMN "token";
--> statement-breakpoint
ALTER TABLE "candidate_report_links" DROP COLUMN "token";
--> statement-breakpoint
ALTER TABLE "portal_links" DROP COLUMN "token";

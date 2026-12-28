-- Share, candidate report and portal links expire, and only a hash of their
-- token is used from now on.
--
-- A link made before this migration lives as long as a new one, counted
-- from the day it was made, so an old one may close at once.
--
-- The version that is live while this runs still writes `token`. The
-- trigger hashes it, so a link made in those minutes works afterwards too.
-- Nothing reads `token` after that; a later migration drops it together
-- with the trigger.
CREATE FUNCTION link_token_hash() RETURNS trigger AS $$
BEGIN
  NEW.token_hash := encode(sha256(convert_to(NEW.token, 'UTF8')), 'hex');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
ALTER TABLE "share_links"
  ADD COLUMN "token_hash" text,
  ADD COLUMN "expires_at" timestamp with time zone NOT NULL DEFAULT now() + interval '30 days',
  ALTER COLUMN "token" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "candidate_report_links"
  ADD COLUMN "token_hash" text,
  ADD COLUMN "expires_at" timestamp with time zone NOT NULL DEFAULT now() + interval '90 days',
  ALTER COLUMN "token" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "portal_links"
  ADD COLUMN "token_hash" text,
  ADD COLUMN "expires_at" timestamp with time zone NOT NULL DEFAULT now() + interval '30 days',
  ALTER COLUMN "token" DROP NOT NULL;
--> statement-breakpoint
UPDATE "share_links" SET
  "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
  "expires_at" = "created_at" + interval '30 days';
--> statement-breakpoint
UPDATE "candidate_report_links" SET
  "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
  "expires_at" = "created_at" + interval '90 days';
--> statement-breakpoint
UPDATE "portal_links" SET
  "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
  "expires_at" = "created_at" + interval '30 days';
--> statement-breakpoint
ALTER TABLE "share_links" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "candidate_report_links" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "portal_links" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "share_links_token_hash_idx" ON "share_links" ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_report_links_token_hash_idx" ON "candidate_report_links" ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "portal_links_token_hash_idx" ON "portal_links" ("token_hash");
--> statement-breakpoint
CREATE TRIGGER share_links_token_hash BEFORE INSERT ON "share_links"
  FOR EACH ROW WHEN (NEW.token_hash IS NULL AND NEW.token IS NOT NULL)
  EXECUTE FUNCTION link_token_hash();
--> statement-breakpoint
CREATE TRIGGER candidate_report_links_token_hash BEFORE INSERT ON "candidate_report_links"
  FOR EACH ROW WHEN (NEW.token_hash IS NULL AND NEW.token IS NOT NULL)
  EXECUTE FUNCTION link_token_hash();
--> statement-breakpoint
CREATE TRIGGER portal_links_token_hash BEFORE INSERT ON "portal_links"
  FOR EACH ROW WHEN (NEW.token_hash IS NULL AND NEW.token IS NOT NULL)
  EXECUTE FUNCTION link_token_hash();

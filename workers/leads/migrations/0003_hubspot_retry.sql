-- Tracks the HubSpot sync so a failed one is retried instead of lost.
-- hubspot_status: NULL = never queued (HubSpot was off, or the row is older
-- than this change), 'pending', 'done', or 'failed' after the last attempt.
ALTER TABLE leads ADD COLUMN hubspot_status TEXT;
ALTER TABLE leads ADD COLUMN hubspot_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX leads_hubspot_pending ON leads (created_at) WHERE hubspot_status = 'pending';

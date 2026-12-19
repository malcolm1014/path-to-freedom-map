CREATE TABLE IF NOT EXISTS subs (
  id TEXT PRIMARY KEY,       -- hash of the push address
  endpoint TEXT NOT NULL,    -- where the phone's push service listens
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  queue TEXT NOT NULL,       -- upcoming messages, soonest first
  next_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subs_next ON subs (next_at);

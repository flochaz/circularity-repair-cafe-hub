// One row for each volunteer invitation email sent for a session, so its
// Cakemail delivery status can be checked later: processing, delivered,
// bounced or rejected.
export default `CREATE TABLE IF NOT EXISTS event_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  name TEXT,
  email_id TEXT,
  status TEXT NOT NULL DEFAULT 'processing',
  provider_status TEXT,
  error TEXT,
  sent_at INTEGER NOT NULL,
  checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_invitations_event ON event_invitations (event_id, sent_at);`;

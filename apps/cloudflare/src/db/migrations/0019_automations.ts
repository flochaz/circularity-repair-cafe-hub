// Automations, kept as one JSON object on the cafe row.
//
// Examples: email volunteers when a session is created, and send the session's
// newsletter opt-ins to Yapla when it ends. Keeping this in one column means a
// new automation does not need a new database migration.
export default `ALTER TABLE cafes ADD COLUMN automations TEXT NOT NULL DEFAULT '{}';`;

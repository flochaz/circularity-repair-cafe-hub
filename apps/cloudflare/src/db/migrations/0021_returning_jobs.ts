// An item paused "coming back with a part" can be brought into a later session
// as a new repair. The new row points at the original, so both sessions stay
// linked and the statistics can count how the returning item ended.
//
// No foreign key on purpose: a backup restores repair_jobs in one pass, and a
// follow-up may appear before its original in the file. The app checks the
// link when it creates it.
//
// SQLite allows several NULLs in a UNIQUE index, so every ordinary job is
// unaffected; only a second follow-up of the same original is refused.
export default `ALTER TABLE repair_jobs ADD COLUMN previous_job_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_repair_jobs_previous_job_id ON repair_jobs(previous_job_id);`;

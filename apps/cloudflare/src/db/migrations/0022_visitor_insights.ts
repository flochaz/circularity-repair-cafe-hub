// A few details the cafe asked for after running its first sessions:
//
//   referral_source    how the visitor heard about the cafe
//   purchase_year      roughly when the item was bought
//   repair_difficulty  the repairer's verdict: easy, medium, hard
//   created_by_id      the staff member who entered the form; null when the
//                      visitor checked the item in themselves
//
// The pre-registration form collects the first two too, so they carry over
// when the item arrives.
export default `ALTER TABLE repair_jobs ADD COLUMN referral_source TEXT;
ALTER TABLE repair_jobs ADD COLUMN purchase_year INTEGER;
ALTER TABLE repair_jobs ADD COLUMN repair_difficulty TEXT;
ALTER TABLE repair_jobs ADD COLUMN created_by_id TEXT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_repair_jobs_created_by_id ON repair_jobs(created_by_id);
ALTER TABLE pre_registrations ADD COLUMN referral_source TEXT;
ALTER TABLE pre_registrations ADD COLUMN purchase_year INTEGER;`;

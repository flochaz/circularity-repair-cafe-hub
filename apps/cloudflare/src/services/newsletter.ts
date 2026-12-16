// =============================================================================
//  Newsletter subscribers
//  ---------------------------------------------------------------------------
//  The database side of the newsletter: who said yes, and a note of the last
//  push to Yapla. The Cakemail call itself lives in services/cakemail.ts.
//
//  Only an explicit newsletter opt-in counts. The ordinary repair contact is
//  not used, because agreeing to be contacted about one repair is not the same
//  as agreeing to a mailing list.
// =============================================================================
import { eq, sql } from 'drizzle-orm';
import { db, execute } from '../db/index.js';
import { hubMeta } from '../db/schema.js';
import { cakemailConfig, pushNewsletterContacts, type CakemailImportError } from './cakemail.js';

const LAST_PUSH_KEY = 'newsletter_last_push';

export interface NewsletterContact {
  email: string;
  /** The most recent opt-in time, in milliseconds, or null. */
  at: number | null;
}

export interface LastNewsletterPush {
  /** When the push finished, in milliseconds. */
  at: number;
  /** The session that triggered it, or null for a push of everyone. */
  eventId: string | null;
  /** Distinct addresses sent. */
  pushed: number;
  /** Addresses Cakemail accepted. */
  imported: number;
  /** How many Cakemail refused. */
  errorCount: number;
}

export interface NewsletterPushSummary {
  /** False when the cafe has not set the Cakemail token and list. */
  configured: boolean;
  /** The Cakemail list the addresses were sent to, or null when unset. */
  listId: number | null;
  pushed: number;
  imported: number;
  errors: CakemailImportError[];
}

/**
 * Every address that opted in, once each.
 *
 * `since` keeps an export to recent opt-ins. `eventId` keeps a push to one
 * session. Both are optional.
 */
export async function optedInContacts(sinceMs: number | null = null, eventId: string | null = null): Promise<NewsletterContact[]> {
  const rows = await execute<NewsletterContact>(sql`
    SELECT lower(trim(newsletter_email)) AS email, MAX(newsletter_opt_in_at) AS at
    FROM (
      SELECT newsletter_email, newsletter_opt_in, newsletter_opt_in_at, event_id FROM repair_jobs
      UNION ALL
      SELECT newsletter_email, newsletter_opt_in, newsletter_opt_in_at, event_id FROM pre_registrations
    )
    WHERE newsletter_opt_in = 1
      AND newsletter_email IS NOT NULL
      AND trim(newsletter_email) <> ''
      ${sinceMs !== null ? sql`AND newsletter_opt_in_at >= ${sinceMs}` : sql``}
      ${eventId !== null ? sql`AND event_id = ${eventId}` : sql``}
    GROUP BY lower(trim(newsletter_email))
    ORDER BY email
  `);
  return rows.rows;
}

/** The last push attempt, or null when nobody has pushed yet. */
export async function lastNewsletterPush(): Promise<LastNewsletterPush | null> {
  const [row] = await db.select({ value: hubMeta.value }).from(hubMeta).where(eq(hubMeta.key, LAST_PUSH_KEY)).limit(1);
  if (!row) return null;
  try {
    const value = JSON.parse(row.value) as LastNewsletterPush;
    return typeof value?.at === 'number' ? value : null;
  } catch {
    return null;
  }
}

async function recordNewsletterPush(entry: LastNewsletterPush): Promise<void> {
  const value = JSON.stringify(entry);
  await db
    .insert(hubMeta)
    .values({ key: LAST_PUSH_KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: hubMeta.key, set: { value, updatedAt: new Date() } });
}

/**
 * Send every opted-in address, or just one session's, to Cakemail.
 *
 * Calling this twice is safe: Cakemail leaves an address that is already on
 * the list where it is, and never resubscribes somebody who opted out.
 */
export async function pushNewsletter(eventId: string | null = null): Promise<NewsletterPushSummary> {
  const config = await cakemailConfig();
  if (!config) return { configured: false, listId: null, pushed: 0, imported: 0, errors: [] };

  const contacts = await optedInContacts(null, eventId);
  if (contacts.length === 0) return { configured: true, listId: config.listId, pushed: 0, imported: 0, errors: [] };

  const result = await pushNewsletterContacts(contacts.map((contact) => contact.email));
  try {
    await recordNewsletterPush({
      at: Date.now(),
      eventId,
      pushed: result.pushed,
      imported: result.imported,
      errorCount: result.errors.length,
    });
  } catch {
    // The addresses reached Yapla. Remembering that is useful, not essential.
  }
  return { configured: true, ...result, listId: config.listId };
}

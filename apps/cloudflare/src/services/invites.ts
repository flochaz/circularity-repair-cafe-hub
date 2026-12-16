// =============================================================================
//  Volunteer invitations
//  ---------------------------------------------------------------------------
//  When a session is created, the hub can email active volunteers and ask them
//  to sign up for a role. The email uses the same Cakemail account as the
//  newsletter, but a transactional send, not a campaign: it goes to one person
//  at a time and does not add them to a mailing list.
//
//  The link is the session's normal volunteer board. Sending an invitation
//  opens the board and adds the usual roles, so the link works immediately.
//
//  The settings, including the sender and the wording, live in the cafe's
//  `automations` blob. See Settings > Automations.
// =============================================================================
import { asc, eq } from 'drizzle-orm';
import { readAutomationSettings, type AutomationSettings } from '@circularity/shared';
import { db } from '../db/index.js';
import { cafes, events, users, venues } from '../db/schema.js';
import { CakemailError, sendCakemailEmail, type CakemailAuth } from './cakemail.js';
import { readCakemailSettings } from './cakemailSettings.js';
import { ensureSignupBoard } from './rota.js';
import { localToday } from '../lib/dates.js';
import { env } from '../env.js';

/**
 * A free Cloudflare Worker allows about 50 outbound requests per invocation.
 * Leave room for the database work and stop before that line.
 */
const MAX_RECIPIENTS = 40;

export class InviteError extends Error {
  constructor(
    message: string,
    readonly code = 'invite/failed',
  ) {
    super(message);
    this.name = 'InviteError';
  }
}

export interface InviteRecipient {
  email: string;
  name: string;
}

export interface InviteResult {
  /** True when the automation is off and nothing was read or sent. */
  skipped: boolean;
  reason: string | null;
  recipients: number;
  sent: number;
  failed: number;
  signupUrl: string | null;
  errors: Array<{ email: string; message: string }>;
}

function skipped(reason: string): InviteResult {
  return { skipped: true, reason, recipients: 0, sent: 0, failed: 0, signupUrl: null, errors: [] };
}

/** Format an ISO date the way the rest of the hub shows a session date. */
export function formatEventDate(iso: string): string {
  const date = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(env.LANGUAGE === 'fr' ? 'fr-FR' : 'en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Replace {event}, {date}, {link} and the other placeholders in the template. */
export function fillInviteTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/gi, (match, key: string) => (key.toLowerCase() in values ? values[key.toLowerCase()]! : match));
}

/**
 * The people who should receive an invitation. Inactive accounts and accounts
 * without an email address are left out, and an address appears only once.
 */
export async function inviteRecipients(
  audience: AutomationSettings['inviteAudience'],
  userIds?: string[],
): Promise<InviteRecipient[]> {
  const rows = await db
    .select({ id: users.id, email: users.email, name: users.displayName, role: users.role })
    .from(users)
    .where(eq(users.isActive, true))
    .orderBy(asc(users.displayName));

  const selected = userIds ? new Set(userIds) : null;
  const seen = new Set<string>();
  const recipients: InviteRecipient[] = [];
  for (const row of rows) {
    // A manual choice from the event page wins over the saved audience.
    if (selected && !selected.has(row.id)) continue;
    if (!selected && audience === 'repairers' && row.role !== 'repairer') continue;
    const email = row.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    recipients.push({ email, name: row.name });
  }
  return recipients;
}

/**
 * Send the invitation for one session.
 *
 * `force` is used by the button on the event page: it sends even when the
 * "when a session is created" switch is off.
 */
export async function sendVolunteerInvites(
  eventId: string,
  options: { force?: boolean; userIds?: string[] } = {},
): Promise<InviteResult> {
  const [cafe] = await db.select().from(cafes).limit(1);
  if (!cafe) throw new InviteError('Cafe not initialized', 'cafe/missing');
  const settings = readAutomationSettings(cafe.automations);

  if (!options.force && !settings.inviteOnCreate) return skipped('Automatic volunteer invitations are off');
  const cakemail = await readCakemailSettings();
  if (!cakemail.token) throw new InviteError('Set the Cakemail token in Settings > Automations first', 'invite/no_token');
  if (!settings.inviteSenderId) {
    throw new InviteError('Choose a Cakemail sender in Settings > Automations first', 'invite/no_sender');
  }
  const auth: CakemailAuth = { token: cakemail.token, accountId: cakemail.accountId };

  const [row] = await db
    .select({ event: events, venue: venues })
    .from(events)
    .innerJoin(venues, eq(venues.id, events.venueId))
    .where(eq(events.id, eventId))
    .limit(1);
  if (!row) throw new InviteError('Event not found', 'event/not_found');
  if (row.event.status === 'cancelled' || row.event.status === 'completed') {
    throw new InviteError('This session has ended or was cancelled', 'invite/not_open');
  }
  if (!cafe.publicUrl.trim()) {
    throw new InviteError('Set the public URL in Cafe profile before sending invitations', 'invite/no_public_url');
  }

  const board = await ensureSignupBoard(eventId);
  if (!board.shareUrl) {
    throw new InviteError('Set the public URL in Cafe profile before sending invitations', 'invite/no_public_url');
  }

  const recipients = await inviteRecipients(settings.inviteAudience, options.userIds);
  if (recipients.length === 0) {
    return {
      skipped: false,
      reason: 'No active volunteers with an email address',
      recipients: 0,
      sent: 0,
      failed: 0,
      signupUrl: board.shareUrl,
      errors: [],
    };
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new InviteError(
      `There are ${recipients.length} recipients. This hub sends at most ${MAX_RECIPIENTS} invitations in one go. Deactivate some accounts, or send the rest by hand.`,
      'invite/too_many',
    );
  }

  const values = {
    event: row.event.name,
    date: formatEventDate(row.event.date),
    start: row.event.startTime.slice(0, 5),
    end: row.event.endTime.slice(0, 5),
    venue: row.venue.name,
    cafe: cafe.name,
    link: board.shareUrl,
  };

  let sent = 0;
  let failed = 0;
  const errors: Array<{ email: string; message: string }> = [];
  for (const person of recipients) {
    try {
      await sendCakemailEmail({
        to: person.email,
        subject: fillInviteTemplate(settings.inviteSubject, { ...values, volunteer: person.name }),
        text: fillInviteTemplate(settings.inviteBody, { ...values, volunteer: person.name }),
        senderId: settings.inviteSenderId!,
        senderName: cafe.name,
        replyTo: settings.inviteReplyTo,
      }, auth);
      sent++;
    } catch (err) {
      // A bad token or a missing permission will fail for everybody. Stop
      // rather than making the same failing request for every volunteer.
      if (err instanceof CakemailError && (err.status === 401 || err.status === 403 || err.status === 404 || err.status === 429)) throw err;
      failed++;
      errors.push({ email: person.email, message: err instanceof CakemailError ? err.message : 'Could not send the email' });
    }
  }

  return {
    skipped: false,
    reason: null,
    recipients: recipients.length,
    sent,
    failed,
    signupUrl: board.shareUrl,
    errors,
  };
}

/**
 * Send one copy to the admin who is setting this up, with sample session
 * details. It uses the saved settings, so the admin can check the real subject
 * and wording before a session exists.
 */
export async function sendVolunteerInviteTest(
  to: string,
  adminName: string,
): Promise<{ sent: boolean; error: string | null; emailId: string | null; status: string | null }> {
  const [cafe] = await db.select().from(cafes).limit(1);
  if (!cafe) throw new InviteError('Cafe not initialized', 'cafe/missing');
  const settings = readAutomationSettings(cafe.automations);
  const cakemail = await readCakemailSettings();
  if (!cakemail.token) throw new InviteError('Set the Cakemail token in Settings > Automations first', 'invite/no_token');
  if (!settings.inviteSenderId) {
    throw new InviteError('Choose a Cakemail sender in Settings > Automations first', 'invite/no_sender');
  }
  const auth: CakemailAuth = { token: cakemail.token, accountId: cakemail.accountId };

  const [venue] = await db.select({ name: venues.name }).from(venues).orderBy(asc(venues.createdAt)).limit(1);
  const base = (cafe.publicUrl ?? '').replace(/\/$/, '') || 'https://example.org';
  const values = {
    event: 'Sample repair session',
    date: formatEventDate(localToday()),
    start: '10:00',
    end: '14:00',
    venue: venue?.name ?? 'The village hall',
    cafe: cafe.name,
    link: `${base}/rota/sample-link`,
    volunteer: adminName,
  };

  try {
    const result = await sendCakemailEmail(
      {
        to,
        subject: `[Test] ${fillInviteTemplate(settings.inviteSubject, values)}`,
        text: fillInviteTemplate(settings.inviteBody, values),
        senderId: settings.inviteSenderId!,
        senderName: cafe.name,
        replyTo: settings.inviteReplyTo,
      },
      auth,
    );
    return { sent: true, error: null, emailId: result.id, status: result.status };
  } catch (err) {
    return {
      sent: false,
      error: err instanceof CakemailError ? err.message : 'Could not send the test email',
      emailId: err instanceof CakemailError ? err.emailId : null,
      status: err instanceof CakemailError ? err.emailStatus : null,
    };
  }
}

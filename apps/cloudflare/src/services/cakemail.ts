// =============================================================================
//  Newsletter subscribers to Yapla
//  ---------------------------------------------------------------------------
//  Yapla Newsletters is the Cakemail app with Yapla's name on it. The Yapla
//  API itself starts on the Plus plan and does not expose the newsletter
//  audience, but the Cakemail API sits underneath the same list. A Cakemail
//  personal access token can add contacts to that list directly.
//
//  The token is a Worker secret. It must have the `contacts:import` scope, and
//  `contacts:write` if you ever want to add contacts one at a time.
//
//  Two rules matter here:
//
//    - Only addresses the visitor explicitly opted in to are sent. The caller
//      builds that list from the newsletter consent columns, never from the
//      ordinary repair contact field.
//    - An address that unsubscribed in Yapla stays unsubscribed. We always ask
//      Cakemail not to resubscribe, and we do not remove tags or interests.
// =============================================================================
import { APP_VERSION } from '../version.js';
import { readCakemailSettings } from './cakemailSettings.js';

const API_BASE = 'https://api.cakemail.dev';
const IMPORT_PATH = '/import-contacts';
/** Cakemail accepts at most this many contacts in one import. */
const MAX_PER_IMPORT = 1000;
const TIMEOUT_MS = 20_000;

export interface CakemailConfig {
  token: string;
  listId: number;
  accountId: number | null;
}

export interface CakemailSender {
  id: string;
  name: string;
  email: string;
  confirmed: boolean;
}

export interface CakemailAuth {
  token: string;
  accountId: number | null;
}

export interface CakemailEmailOptions {
  to: string;
  subject: string;
  text: string;
  senderId: string;
  senderName?: string | null;
  replyTo?: string | null;
}

export interface CakemailImportError {
  email: string;
  message: string;
}

export interface CakemailPushResult {
  /** How many distinct addresses we asked Cakemail to add. */
  pushed: number;
  /** How many Cakemail reported as imported. */
  imported: number;
  /** Addresses Cakemail refused, with its reason. */
  errors: CakemailImportError[];
}

/** A failure we can explain to an admin without leaking the token. */
export class CakemailError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    /** The Cakemail submission id, when the request reached the API. */
    readonly emailId: string | null = null,
    /** The submission status, such as queued, rejected or error. */
    readonly emailStatus: string | null = null,
  ) {
    super(message);
    this.name = 'CakemailError';
  }
}

/** The token and optional account, or null when the cafe has not set a token. */
async function cakemailAuth(): Promise<CakemailAuth | null> {
  const settings = await readCakemailSettings();
  if (!settings.token) return null;
  return { token: settings.token, accountId: settings.accountId };
}

/** The settings needed to push, or null when the cafe has not set them. */
export async function cakemailConfig(): Promise<CakemailConfig | null> {
  const settings = await readCakemailSettings();
  if (!settings.token || !settings.listId) return null;
  return { token: settings.token, listId: settings.listId, accountId: settings.accountId };
}

export async function cakemailConfigured(): Promise<boolean> {
  return (await cakemailConfig()) !== null;
}

/**
 * The sender identities in the Cakemail account. A cafe picks one in Settings.
 * Needs the `senders:read` scope on the token.
 */
export async function listCakemailSenders(): Promise<CakemailSender[]> {
  const auth = await cakemailAuth();
  if (!auth) throw new CakemailError('Cakemail is not set up', null);

  const url = new URL(`${API_BASE}/brands/default/senders`);
  url.searchParams.set('per_page', '100');
  if (auth.accountId) url.searchParams.set('account_id', String(auth.accountId));

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${auth.token}`,
      'User-Agent': `circularity-repair-cafe-hub/${APP_VERSION}`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Fall through to the status and the short reason below.
  }
  if (!response.ok) {
    throw new CakemailError(`Cakemail refused the sender list (${response.status}): ${describeError(body, text)}`, response.status);
  }
  const rows = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => {
      const item = row as { id?: unknown; name?: unknown; email?: unknown; confirmed?: unknown };
      return {
        id: typeof item.id === 'string' ? item.id : String(item.id ?? ''),
        name: typeof item.name === 'string' ? item.name : '',
        email: typeof item.email === 'string' ? item.email : '',
        confirmed: item.confirmed === true,
      };
    })
    .filter((sender) => sender.id);
}

/**
 * Send one transactional email through Cakemail. The cafe chooses the sender
 * in Settings. A per-recipient failure is returned to the caller, not thrown
 * across the whole batch.
 */
export async function sendCakemailEmail(
  options: CakemailEmailOptions,
  authOverride?: CakemailAuth,
): Promise<{ id: string | null; status: string | null }> {
  const auth = authOverride ?? (await cakemailAuth());
  if (!auth) throw new CakemailError('Cakemail is not set up', null);
  if (!options.senderId) throw new CakemailError('Choose a sender in Settings > Automations first', null);

  const url = new URL(`${API_BASE}/v2/emails`);
  if (auth.accountId) url.searchParams.set('account_id', String(auth.accountId));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      'User-Agent': `circularity-repair-cafe-hub/${APP_VERSION}`,
    },
    body: JSON.stringify({
      sender: {
        id: options.senderId,
        ...(options.senderName ? { name: options.senderName } : {}),
      },
      email: options.to,
      content: {
        type: 'transactional',
        subject: options.subject,
        text: options.text,
        encoding: 'utf-8',
      },
      tags: ['repair-cafe-hub'],
      ...(options.replyTo
        ? { additional_headers: [{ name: 'Reply-To', value: options.replyTo }] }
        : {}),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // A proxy or an outage can return HTML.
  }
  if (!response.ok) {
    throw new CakemailError(`Cakemail refused the email (${response.status}): ${describeError(body, text)}`, response.status);
  }

  const reply = body as { submitted?: unknown; data?: { id?: unknown; status?: unknown } } | null;
  const id = typeof reply?.data?.id === 'string' ? reply.data.id : null;
  const status = typeof reply?.data?.status === 'string' ? reply.data.status : null;
  if (reply?.submitted === false || status === 'rejected' || status === 'error') {
    throw new CakemailError(
      `Cakemail did not accept the email (status: ${status ?? 'unknown'}${id ? `, id: ${id}` : ''}). Check that the sender is confirmed and allowed to send.`,
      200,
      id,
      status,
    );
  }
  return { id, status };
}

/**
 * Add newsletter addresses to the Cakemail list.
 *
 * This uses Cakemail's bulk import so a whole session is one request. Import
 * is idempotent: an address already on the list is left alone. `resubscribe`
 * is false on purpose, and tags and interests are kept.
 */
export async function pushNewsletterContacts(emails: string[]): Promise<CakemailPushResult> {
  const config = await cakemailConfig();
  if (!config) throw new CakemailError('Cakemail is not set up', null);

  // One person may have brought several items, or come back another day.
  const unique = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const errors: CakemailImportError[] = [];
  let imported = 0;

  for (let start = 0; start < unique.length; start += MAX_PER_IMPORT) {
    const chunk = unique.slice(start, start + MAX_PER_IMPORT);
    const result = await importChunk(config, chunk);
    imported += result.imported;
    errors.push(...result.errors);
  }

  return { pushed: unique.length, imported, errors };
}

/** Add addresses as unsubscribed, which immediately takes them off the list. */
export async function unsubscribeCakemailContacts(emails: string[]): Promise<CakemailPushResult> {
  const config = await cakemailConfig();
  if (!config) throw new CakemailError('Cakemail is not set up', null);

  const unique = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const errors: CakemailImportError[] = [];
  let imported = 0;
  for (let start = 0; start < unique.length; start += MAX_PER_IMPORT) {
    const chunk = unique.slice(start, start + MAX_PER_IMPORT);
    const result = await importChunk(config, chunk, 'unsubscribed');
    imported += result.imported;
    errors.push(...result.errors);
  }
  return { pushed: unique.length, imported, errors };
}

export interface CakemailCampaign {
  id: number;
  name: string;
  status: string;
  /** Scheduled or created time, in milliseconds. */
  at: number | null;
}

export interface CakemailListStats {
  activeContacts: number;
  pendingContacts: number;
  unsubscribedContacts: number;
  invalidContacts: number;
  deletedContacts: number;
  openRate: number;
  clickRate: number;
}

export interface CakemailContact {
  id: number;
  email: string;
  status: string;
  /** Subscription time, in milliseconds. */
  subscribedOn: number | null;
}

export interface CakemailContactPage {
  count: number;
  contacts: CakemailContact[];
}

export interface CakemailEmailStatus {
  status: string;
  hardBounced: boolean;
  softBounced: boolean;
  unsubscribed: boolean;
  reportedAsSpam: boolean;
  provider: string | null;
}

async function getJson<T>(auth: CakemailAuth, path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${API_BASE}${path}`);
  if (auth.accountId) url.searchParams.set('account_id', String(auth.accountId));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${auth.token}`,
      'User-Agent': `circularity-repair-cafe-hub/${APP_VERSION}`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // A proxy or an outage can return HTML. The status still tells the story.
  }
  if (!response.ok) {
    throw new CakemailError(`Cakemail refused the request (${response.status}): ${describeError(body, text)}`, response.status);
  }
  return body as T;
}

function asNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Current delivery status of one Email API message. Needs emailapi:read. */
export async function getCakemailEmailStatus(emailId: string): Promise<CakemailEmailStatus> {
  const auth = await cakemailAuth();
  if (!auth) throw new CakemailError('Cakemail is not set up', null);
  const body = await getJson<{
    status?: unknown;
    hard_bounced?: unknown;
    soft_bounced?: unknown;
    unsubscribed?: unknown;
    reported_as_spam?: unknown;
    provider?: unknown;
  }>(auth, `/v2/emails/${encodeURIComponent(emailId)}`);
  return {
    status: typeof body.status === 'string' ? body.status : 'unknown',
    hardBounced: body.hard_bounced === true,
    softBounced: body.soft_bounced === true,
    unsubscribed: body.unsubscribed === true,
    reportedAsSpam: body.reported_as_spam === true,
    provider: typeof body.provider === 'string' ? body.provider : null,
  };
}

/** Recently delivered campaigns for this list, newest first. */
export async function listCakemailCampaigns(listId: number): Promise<CakemailCampaign[]> {
  const auth = await cakemailAuth();
  if (!auth) throw new CakemailError('Cakemail is not set up', null);
  const body = await getJson<{ data?: unknown }>(auth, '/campaigns', {
    filter: `list_id==${listId};status==delivered`,
    sort: '-scheduled_for',
    per_page: '20',
  });
  const rows = Array.isArray(body.data) ? body.data : [];
  return rows
    .map((row) => {
      const item = row as { id?: unknown; name?: unknown; status?: unknown; scheduled_for?: unknown; created_on?: unknown };
      return {
        id: asNumber(item.id),
        name: typeof item.name === 'string' ? item.name : `Campaign ${asNumber(item.id)}`,
        status: typeof item.status === 'string' ? item.status : 'delivered',
        at: asNumber(item.scheduled_for) || asNumber(item.created_on) || null,
      };
    })
    .filter((campaign) => campaign.id > 0);
}

/** The list size and the main rates Cakemail reports for it. */
export async function getCakemailListStats(listId: number): Promise<CakemailListStats> {
  const auth = await cakemailAuth();
  if (!auth) throw new CakemailError('Cakemail is not set up', null);
  const body = await getJson<{ data?: unknown }>(auth, `/reports/lists/${listId}`);
  const data = (body.data ?? {}) as Record<string, unknown>;
  return {
    activeContacts: asNumber(data.active_contacts),
    pendingContacts: asNumber(data.pending_contacts),
    unsubscribedContacts: asNumber(data.unsubscribed_contacts),
    invalidContacts: asNumber(data.invalid_contacts),
    deletedContacts: asNumber(data.deleted_contacts),
    openRate: asNumber(data.open_rate),
    clickRate: asNumber(data.click_rate),
  };
}

export interface CakemailCampaignStats {
  sent: number;
  uniqueOpens: number;
  uniqueClicks: number;
  unsubscribes: number;
  openRate: number;
}

export async function getCakemailCampaignStats(campaignId: number): Promise<CakemailCampaignStats> {
  const auth = await cakemailAuth();
  if (!auth) throw new CakemailError('Cakemail is not set up', null);
  const body = await getJson<{ data?: unknown }>(auth, `/reports/campaigns/${campaignId}`);
  const data = (body.data ?? {}) as Record<string, unknown>;
  return {
    sent: asNumber(data.sent_emails),
    uniqueOpens: asNumber(data.unique_opens),
    uniqueClicks: asNumber(data.unique_clicks),
    unsubscribes: asNumber(data.unsubscribes),
    openRate: asNumber(data.open_rate),
  };
}

/**
 * Contacts matching a Cakemail JSON filter, oldest subscribers first.
 *
 * The filter language has `sent`, `notopen`, `notengaged` and friends, so the
 * expensive engagement work happens on Cakemail's side.
 */
export async function listCakemailContacts(
  filter: unknown,
  options: { page?: number; perPage?: number } = {},
): Promise<CakemailContactPage> {
  const config = await cakemailConfig();
  if (!config) throw new CakemailError('Cakemail is not set up', null);
  const body = await getJson<{ data?: unknown; pagination?: { count?: unknown } }>(
    { token: config.token, accountId: config.accountId },
    `/lists/${config.listId}/contacts`,
    {
      json: JSON.stringify(filter),
      page: String(options.page ?? 1),
      per_page: String(options.perPage ?? 50),
      with_count: 'true',
      sort: '+subscribed_on',
    },
  );
  const rows = Array.isArray(body.data) ? body.data : [];
  return {
    count: asNumber(body.pagination?.count),
    contacts: rows.map((row) => {
      const item = row as { id?: unknown; email?: unknown; status?: unknown; subscribed_on?: unknown };
      return {
        id: asNumber(item.id),
        email: typeof item.email === 'string' ? item.email : '',
        status: typeof item.status === 'string' ? item.status : '',
        subscribedOn: asNumber(item.subscribed_on) || null,
      };
    }),
  };
}

async function importChunk(
  config: CakemailConfig,
  emails: string[],
  importTo: 'active' | 'unsubscribed' = 'active',
): Promise<CakemailPushResult> {
  const url = new URL(`${API_BASE}/lists/${config.listId}${IMPORT_PATH}`);
  if (config.accountId) url.searchParams.set('account_id', String(config.accountId));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      'User-Agent': `circularity-repair-cafe-hub/${APP_VERSION}`,
    },
    body: JSON.stringify({
      contacts: emails.map((email) => ({ email })),
      import_to: importTo,
      resubscribe: false,
      // Keep whatever tags and interests the cafe already set in Yapla.
      remove_tags: false,
      remove_interests: false,
      // The reply is only used for counts and per-address errors.
      contact_details: false,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // A proxy or an outage can return HTML. The status still tells the story.
  }

  if (!response.ok) {
    throw new CakemailError(`Cakemail refused the import (${response.status}): ${describeError(body, text)}`, response.status);
  }

  const reply = body as { id?: unknown; errors?: unknown; imported?: unknown } | null;
  const errors = readErrors(reply?.errors, emails);
  const ids = Array.isArray(reply?.id) ? reply.id.length : 0;
  const imported = reply?.imported === false ? 0 : ids || Math.max(0, emails.length - errors.length);
  if (reply?.imported === false && errors.length === 0) {
    throw new CakemailError('Cakemail did not import the contacts and gave no reason', response.status);
  }

  return { pushed: emails.length, imported, errors };
}

/** Turn Cakemail's per-contact errors into something an admin can act on. */
function readErrors(value: unknown, emails: string[]): CakemailImportError[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const row = entry as { loc?: unknown; msg?: unknown };
    const loc = Array.isArray(row.loc) ? row.loc : [];
    const index = loc.find((part): part is number => typeof part === 'number');
    return {
      email: typeof index === 'number' ? (emails[index] ?? '') : '',
      message: typeof row.msg === 'string' && row.msg.trim() ? row.msg : 'Cakemail rejected this address',
    };
  });
}

/** A short reason from a failed reply, without dumping the whole body. */
function describeError(body: unknown, text: string): string {
  const reply = body as { detail?: unknown; message?: unknown; error?: unknown } | null;
  if (typeof reply?.detail === 'string') return reply.detail.slice(0, 300);
  if (Array.isArray(reply?.detail)) {
    const first = reply.detail[0] as { msg?: unknown } | undefined;
    if (typeof first?.msg === 'string') return first.msg.slice(0, 300);
  }
  if (typeof reply?.message === 'string') return reply.message.slice(0, 300);
  if (typeof reply?.error === 'string') return reply.error.slice(0, 300);
  const plain = text.trim();
  return plain ? plain.slice(0, 300) : 'no reason given';
}

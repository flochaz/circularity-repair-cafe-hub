// Newsletter consent and the export that feeds Yapla: only people who ticked
// the box are included, once each, whatever they typed as their repair contact.
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, freshHub, setUpHub } from './helpers.js';

const today = new Date().toISOString().slice(0, 10);

let admin = '';
let checkInToken = '';

beforeAll(async () => {
  await freshHub();
  const setup = await setUpHub();
  admin = setup.token;
  const venues = await call('/api/admin/venues', { token: admin });
  const created = await call('/api/admin/events', {
    token: admin,
    json: {
      name: 'Newsletter session',
      venueId: venues.body[0].id,
      date: today,
      startTime: '10:00',
      endTime: '13:00',
      isPublished: true,
    },
  });
  checkInToken = created.body.checkInToken;
  await call(`/api/admin/events/${created.body.id}/activate`, { method: 'POST', token: admin });
});

function checkIn(extra: Record<string, unknown> = {}) {
  return call(`/api/checkin/${checkInToken}/jobs`, {
    json: {
      customerName: 'Sam',
      gdprConsent: true,
      itemDescription: 'Toaster',
      faultDescription: 'Dead',
      ...extra,
    },
  });
}

/**
 * Run something as if the Worker had a Cakemail token and list.
 *
 * The test Worker reads its bindings from `cloudflare:workers`, so changing
 * that object is what reaches the route. `withEnv` only reaches code called
 * directly from the test file, not code behind `worker.fetch`.
 */
async function withCakemail<T>(run: () => Promise<T>): Promise<T> {
  const bindings = env as unknown as Record<string, unknown>;
  const previous = {
    token: bindings.CAKEMAIL_TOKEN,
    list: bindings.CAKEMAIL_LIST_ID,
    account: bindings.CAKEMAIL_ACCOUNT_ID,
  };
  bindings.CAKEMAIL_TOKEN = 'test-token';
  bindings.CAKEMAIL_LIST_ID = '9524050';
  bindings.CAKEMAIL_ACCOUNT_ID = '42';
  try {
    return await run();
  } finally {
    bindings.CAKEMAIL_TOKEN = previous.token;
    bindings.CAKEMAIL_LIST_ID = previous.list;
    bindings.CAKEMAIL_ACCOUNT_ID = previous.account;
  }
}

/** A pretend Cakemail that remembers what it was asked to import. */
function cakemail(answer: () => Response) {
  const sent: Array<{ url: string; auth: string | null; body: any }> = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(input),
      auth: headers.get('Authorization'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    return answer();
  });
  return { sent, spy };
}

afterEach(() => vi.restoreAllMocks());

describe('newsletter opt-in', () => {
  it('stores consent and exports each opted-in address once', async () => {
    expect((await checkIn({ customerEmail: 'Visitor@Example.org', newsletterOptIn: true, newsletterEmail: 'Visitor@Example.org' })).status).toBe(200);
    expect((await checkIn({ newsletterOptIn: false })).status).toBe(200);
    // An email given only for the repair is not newsletter consent.
    expect((await checkIn({ customerEmail: 'repair-only@example.org', newsletterOptIn: false })).status).toBe(200);
    // The same person on another item: same address, stored in another case.
    expect((await checkIn({ newsletterOptIn: true, newsletterEmail: 'visitor@example.org' })).status).toBe(200);

    // The visitor's own email is stored, lowercased, apart from the newsletter one.
    const { env } = await import('cloudflare:workers');
    const DB = (env as unknown as { DB: D1Database }).DB;
    const stored = await DB.prepare("SELECT customer_email FROM repair_jobs WHERE newsletter_opt_in = 1 AND customer_email IS NOT NULL LIMIT 1").first<{ customer_email: string }>();
    expect(stored?.customer_email).toBe('visitor@example.org');

    const summary = await call('/api/admin/newsletter', { token: admin });
    expect(summary.status).toBe(200);
    expect(summary.body.count).toBe(1);

    const csv = await call('/api/admin/newsletter/export.csv', { token: admin });
    expect(csv.status).toBe(200);
    const text = await csv.raw.text();
    expect(text.split('\n')[0]).toContain('email,Newsletter');
    expect(text).toContain('visitor@example.org,yes');
    expect(text.match(/visitor@example\.org/g)?.length).toBe(1);
    expect(text).not.toContain('repair-only@example.org');
  });

  it('refuses an opt-in without an email', async () => {
    const res = await checkIn({ newsletterOptIn: true, newsletterEmail: null });
    expect(res.status).toBe(400);
  });

  it('keeps the export to admins', async () => {
    expect((await call('/api/admin/newsletter')).status).toBe(401);
    expect((await call('/api/admin/newsletter/export.csv')).status).toBe(401);
  });

  it('can limit the export to recent opt-ins', async () => {
    const recent = await call(`/api/admin/newsletter?since=${today}`, { token: admin });
    expect(recent.body.count).toBe(1);
    const older = await call('/api/admin/newsletter?since=2000-01-01', { token: admin });
    expect(older.body.count).toBe(1);
  });

  it('pushes the opted-in addresses to Cakemail once each', async () => {
    const fake = cakemail(() => Response.json({ id: [101], imported: true, import_id: 'import-1' }, { status: 201 }));

    const res = await withCakemail(() => call('/api/admin/newsletter/sync', { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, pushed: 1, imported: 1, errors: [] });
    expect(JSON.stringify(res.body)).not.toContain('test-token');

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.url).toBe('https://api.cakemail.dev/lists/9524050/import-contacts?account_id=42');
    expect(fake.sent[0]!.auth).toBe('Bearer test-token');
    expect(fake.sent[0]!.body).toMatchObject({
      contacts: [{ email: 'visitor@example.org' }],
      import_to: 'active',
      resubscribe: false,
      remove_tags: false,
      remove_interests: false,
      contact_details: false,
    });

    const summary = await withCakemail(() => call('/api/admin/newsletter', { token: admin }));
    expect(summary.body.configured).toBe(true);
    expect(summary.body.lastPush).toMatchObject({ pushed: 1, imported: 1, errorCount: 0, eventId: null });
  });

  it('reports that Cakemail is not set up instead of failing silently', async () => {
    const res = await call('/api/admin/newsletter/sync', { method: 'POST', token: admin, json: {} });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('newsletter/not_configured');
  });

  it('keeps the Cakemail reason when the token is refused', async () => {
    cakemail(() => Response.json({ detail: 'Invalid or expired token' }, { status: 401 }));
    const res = await withCakemail(() => call('/api/admin/newsletter/sync', { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('newsletter/push_failed');
    expect(res.body.error).toContain('401');
    expect(JSON.stringify(res.body)).not.toContain('test-token');
  });

  it('pushes that session when the event is completed', async () => {
    const fake = cakemail(() => Response.json({ id: [101], imported: true }, { status: 201 }));
    const events = await call('/api/admin/events?status=active', { token: admin });
    const eventId = events.body[0].id;

    const res = await withCakemail(() => call(`/api/admin/events/${eventId}/complete`, { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(200);
    expect(res.body.newsletter).toMatchObject({ configured: true, pushed: 1, imported: 1, errors: [] });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.body.contacts).toEqual([{ email: 'visitor@example.org' }]);
  });
});

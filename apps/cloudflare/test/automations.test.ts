// Automations: the settings the cafe saves, the volunteer invitation sent when
// a session is created, and the switch that decides whether the newsletter is
// pushed when a session ends.
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, freshHub, setUpHub } from './helpers.js';

const today = new Date().toISOString().slice(0, 10);
let admin = '';
let venueId = '';

beforeAll(async () => {
  await freshHub();
  const setup = await setUpHub();
  admin = setup.token;
  const venues = await call('/api/admin/venues', { token: admin });
  venueId = venues.body[0].id;
});

/** Run something as if the Worker had a Cakemail token. */
async function withCakemail<T>(run: () => Promise<T>): Promise<T> {
  const bindings = env as unknown as Record<string, unknown>;
  const previous = {
    token: bindings.CAKEMAIL_TOKEN,
    list: bindings.CAKEMAIL_LIST_ID,
    account: bindings.CAKEMAIL_ACCOUNT_ID,
  };
  bindings.CAKEMAIL_TOKEN = 'test-token';
  bindings.CAKEMAIL_LIST_ID = '9521056';
  bindings.CAKEMAIL_ACCOUNT_ID = '42';
  try {
    return await run();
  } finally {
    bindings.CAKEMAIL_TOKEN = previous.token;
    bindings.CAKEMAIL_LIST_ID = previous.list;
    bindings.CAKEMAIL_ACCOUNT_ID = previous.account;
  }
}

/** Run without any Cakemail Worker variables, so only the saved config counts. */
async function withoutCakemail<T>(run: () => Promise<T>): Promise<T> {
  const bindings = env as unknown as Record<string, unknown>;
  const previous = {
    token: bindings.CAKEMAIL_TOKEN,
    list: bindings.CAKEMAIL_LIST_ID,
    account: bindings.CAKEMAIL_ACCOUNT_ID,
  };
  bindings.CAKEMAIL_TOKEN = undefined;
  bindings.CAKEMAIL_LIST_ID = undefined;
  bindings.CAKEMAIL_ACCOUNT_ID = undefined;
  try {
    return await run();
  } finally {
    bindings.CAKEMAIL_TOKEN = previous.token;
    bindings.CAKEMAIL_LIST_ID = previous.list;
    bindings.CAKEMAIL_ACCOUNT_ID = previous.account;
  }
}

/** A pretend Cakemail. Remembers every call, and answers by path. */
function cakemail() {
  const sent: Array<{ url: string; method: string; body: any; auth: string | null }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    let body: any = null;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null;
    } catch {
      body = null;
    }
    sent.push({ url, method, body, auth: headers.get('Authorization') });
    if (url.includes('/brands/default/senders')) {
      return Response.json({
        data: [{ id: 'sender-1', name: 'Tinkerton Repair Cafe', email: 'hello@example.org', confirmed: true }],
      });
    }
    if (method === 'GET' && url.includes('/v2/emails/')) {
      return Response.json({
        status: 'delivered',
        hard_bounced: false,
        soft_bounced: false,
        unsubscribed: false,
        reported_as_spam: false,
        provider: 'Gmail',
      });
    }
    if (url.includes('/v2/emails')) {
      return Response.json({ submitted: true, data: { id: 'email-1', status: 'queued' } }, { status: 201 });
    }
    if (url.includes('/import-contacts')) {
      return Response.json({ id: [1], imported: true }, { status: 201 });
    }
    return Response.json({ ok: true });
  });
  return sent;
}

const settings = {
  inviteOnCreate: true,
  inviteAudience: 'all_active',
  inviteSubject: 'Help at {event}',
  inviteBody: 'Hello {volunteer}, please help at {event} at {venue} on {date}. Sign up here: {link}',
  inviteSenderId: 'sender-1',
  inviteReplyTo: 'reply@example.org',
  newsletterOnEnd: false,
};

function saveSettings(patch: Record<string, unknown> = {}) {
  return call('/api/admin/settings/automations', {
    method: 'PATCH',
    token: admin,
    json: { ...settings, ...patch },
  });
}

function createEvent(name: string) {
  return call('/api/admin/events', {
    token: admin,
    json: {
      name,
      venueId,
      date: today,
      startTime: '10:00',
      endTime: '14:00',
      isPublished: true,
    },
  });
}

afterEach(() => vi.restoreAllMocks());

describe('automation settings', () => {
  it('returns defaults and the Cakemail status', async () => {
    const res = await withCakemail(() => call('/api/admin/settings/automations', { token: admin }));
    expect(res.status).toBe(200);
    expect(res.body.settings.inviteOnCreate).toBe(false);
    expect(res.body.settings.newsletterOnEnd).toBe(true);
    expect(res.body.settings.inviteAudience).toBe('all_active');
    expect(res.body.status.cakemailToken).toBe(true);
    expect(res.body.status.newsletterListId).toBe(9521056);
    expect(res.body.status.activeVolunteers).toBeGreaterThan(0);
  });

  it('saves the invitation wording and audience', async () => {
    const res = await saveSettings();
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({
      inviteOnCreate: true,
      inviteAudience: 'all_active',
      inviteSenderId: 'sender-1',
      inviteReplyTo: 'reply@example.org',
      newsletterOnEnd: false,
    });
  });

  it('refuses an invalid reply-to address', async () => {
    const res = await saveSettings({ inviteReplyTo: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  it('lists the Cakemail senders', async () => {
    cakemail();
    const res = await withCakemail(() => call('/api/admin/settings/automations/senders', { token: admin }));
    expect(res.status).toBe(200);
    expect(res.body.senders).toEqual([{ id: 'sender-1', name: 'Tinkerton Repair Cafe', email: 'hello@example.org', confirmed: true }]);
  });
});

describe('volunteer invitations', () => {
  it('emails active volunteers and opens the sign-up board when a session is created', async () => {
    const sent = cakemail();
    const created = await withCakemail(() => createEvent('Autumn repair session'));

    expect(created.status).toBe(200);
    expect(created.body.invite).toMatchObject({ skipped: false, recipients: 1, sent: 1, failed: 0 });

    const email = sent.find((item) => item.url.includes('/v2/emails'));
    expect(email).toBeTruthy();
    expect(email!.body.email).toBe('ada@example.org');
    expect(email!.body.sender.id).toBe('sender-1');
    expect(email!.body.content.subject).toContain('Autumn repair session');
    expect(email!.body.content.text).toContain('Village Hall');
    expect(email!.body.content.text).toContain('/rota/');
    expect(email!.body.additional_headers).toEqual([{ name: 'Reply-To', value: 'reply@example.org' }]);

    const rota = await call(`/api/admin/events/${created.body.id}/rota`, { token: admin });
    expect(rota.body.open).toBe(true);
    expect(rota.body.shareUrl).toMatch(/^https:\/\/hub\.test\/rota\//);
    expect(rota.body.roles.length).toBeGreaterThan(0);
  });

  it('does not email when the switch is off', async () => {
    await saveSettings({ inviteOnCreate: false });
    const sent = cakemail();
    const created = await withCakemail(() => createEvent('Quiet session'));
    expect(created.status).toBe(200);
    expect(created.body.invite.skipped).toBe(true);
    expect(sent.filter((item) => item.url.includes('/v2/emails'))).toHaveLength(0);
  });

  it('can send from the session page even when the switch is off', async () => {
    const sent = cakemail();
    const created = await withCakemail(() => createEvent('Manual invite session'));
    await withCakemail(() => call(`/api/admin/events/${created.body.id}/invites`, { method: 'POST', token: admin, json: {} }));
    const email = sent.find((item) => item.url.includes('/v2/emails'));
    expect(email).toBeTruthy();
    expect(email!.body.email).toBe('ada@example.org');
  });

  it('sends only to the volunteers chosen on the session page', async () => {
    const createdUser = await call('/api/admin/users', {
      token: admin,
      json: { email: 'chosen-volunteer@example.org', displayName: 'Chosen Volunteer', role: 'repairer' },
    });
    expect(createdUser.status).toBe(200);
    const created = await withCakemail(() => createEvent('Chosen volunteers session'));
    const sent = cakemail();
    const res = await withCakemail(() =>
      call(`/api/admin/events/${created.body.id}/invites`, {
        method: 'POST',
        token: admin,
        json: { userIds: [createdUser.body.user.id] },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ recipients: 1, sent: 1, failed: 0 });
    const emails = sent.filter((item) => item.url.includes('/v2/emails'));
    expect(emails).toHaveLength(1);
    expect(emails[0]!.body.email).toBe('chosen-volunteer@example.org');

    const empty = await withCakemail(() =>
      call(`/api/admin/events/${created.body.id}/invites`, {
        method: 'POST',
        token: admin,
        json: { userIds: [] },
      }),
    );
    expect(empty.status).toBe(400);
  });

  it('records invitation delivery status and refreshes it from Cakemail', async () => {
    await saveSettings({ inviteOnCreate: false });
    const user = await call('/api/admin/users', {
      token: admin,
      json: { email: 'status-volunteer@example.org', displayName: 'Status Volunteer', role: 'repairer' },
    });
    const created = await withCakemail(() => createEvent('Delivery status session'));
    cakemail();
    const sent = await withCakemail(() =>
      call(`/api/admin/events/${created.body.id}/invites`, {
        method: 'POST',
        token: admin,
        json: { userIds: [user.body.user.id] },
      }),
    );
    expect(sent.status).toBe(200);

    const detail = await call(`/api/admin/events/${created.body.id}`, { token: admin });
    expect(detail.body.invitations[0]).toMatchObject({
      email: 'status-volunteer@example.org',
      status: 'processing',
      emailId: 'email-1',
    });

    cakemail();
    const refreshed = await withCakemail(() =>
      call(`/api/admin/events/${created.body.id}/invites/refresh`, { method: 'POST', token: admin, json: {} }),
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.checked).toBe(1);
    expect(refreshed.body.pending).toBe(0);
    expect(refreshed.body.invitations[0]).toMatchObject({
      email: 'status-volunteer@example.org',
      status: 'delivered',
      providerStatus: 'delivered',
    });
  });

  it('shows a rejected invitation instead of calling it sent', async () => {
    await saveSettings({ inviteOnCreate: false });
    const user = await call('/api/admin/users', {
      token: admin,
      json: { email: 'rejected-volunteer@example.org', displayName: 'Rejected Volunteer', role: 'repairer' },
    });
    const created = await withCakemail(() => createEvent('Rejected invitation session'));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ submitted: false, data: { id: 'email-rejected', status: 'rejected' } }, { status: 201 }),
    );
    const sent = await withCakemail(() =>
      call(`/api/admin/events/${created.body.id}/invites`, {
        method: 'POST',
        token: admin,
        json: { userIds: [user.body.user.id] },
      }),
    );
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ sent: 0, failed: 1 });
    const detail = await call(`/api/admin/events/${created.body.id}`, { token: admin });
    expect(detail.body.invitations[0]).toMatchObject({
      email: 'rejected-volunteer@example.org',
      status: 'rejected',
      emailId: 'email-rejected',
    });
  });

  it('sends a test to the admin and reports the Cakemail status', async () => {
    const sent = cakemail();
    const res = await withCakemail(() => call('/api/admin/settings/automations/test', { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sent: true, error: null, emailId: 'email-1', status: 'queued' });
    const email = sent.find((item) => item.url.includes('/v2/emails'));
    expect(email!.body.email).toBe('ada@example.org');
    expect(email!.body.content.subject).toMatch(/^\[Test\]/);
  });

  it('reports a Cakemail rejection instead of claiming success', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ submitted: false, data: { id: 'email-2', status: 'rejected' } }, { status: 201 }),
    );
    const res = await withCakemail(() => call('/api/admin/settings/automations/test', { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(200);
    expect(res.body.sent).toBe(false);
    expect(res.body.error).toContain('rejected');
    expect(res.body.emailId).toBe('email-2');
    expect(res.body.status).toBe('rejected');
  });

  it('does not push the newsletter when the end-of-session switch is off', async () => {
    const created = await withCakemail(() => createEvent('Newsletter off session'));
    await call(`/api/admin/events/${created.body.id}/activate`, { method: 'POST', token: admin });
    const checkIn = await call(`/api/checkin/${created.body.checkInToken}/jobs`, {
      json: {
        customerName: 'Sam',
        gdprConsent: true,
        newsletterOptIn: true,
        newsletterEmail: 'sam@example.org',
        itemDescription: 'Toaster',
        faultDescription: 'Dead',
      },
    });
    expect(checkIn.status).toBe(200);

    const sent = cakemail();
    const completed = await withCakemail(() => call(`/api/admin/events/${created.body.id}/complete`, { method: 'POST', token: admin, json: {} }));
    expect(completed.status).toBe(200);
    expect(completed.body.newsletter.pushed).toBe(0);
    expect(sent.filter((item) => item.url.includes('/import-contacts'))).toHaveLength(0);
  });
});

describe('saved Cakemail connection', () => {
  it('stores the token encrypted and never returns it', async () => {
    const res = await withoutCakemail(() =>
      call('/api/admin/settings/automations/cakemail', {
        method: 'PATCH',
        token: admin,
        json: { token: 'saved-token-123', listId: 9521056, accountId: 7 },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toMatchObject({
      cakemailToken: true,
      tokenSource: 'settings',
      newsletterListId: 9521056,
      accountId: 7,
    });
    expect(JSON.stringify(res.body)).not.toContain('saved-token-123');

    const DB = (env as unknown as { DB: D1Database }).DB;
    const row = await DB.prepare("SELECT value FROM hub_meta WHERE key = 'cakemail_token'").first<{ value: string }>();
    expect(row?.value).toMatch(/^v1\./);
    expect(row?.value).not.toContain('saved-token-123');
  });

  it('uses the saved token when Cloudflare has no variables', async () => {
    const sent = cakemail();
    const res = await withoutCakemail(() => call('/api/admin/settings/automations/senders', { token: admin }));
    expect(res.status).toBe(200);
    const request = sent.find((item) => item.url.includes('/brands/default/senders'));
    expect(request?.auth).toBe('Bearer saved-token-123');
    expect(request?.url).toContain('account_id=7');
  });

  it('pushes newsletter contacts to the saved list id', async () => {
    const sent = cakemail();
    const res = await withoutCakemail(() => call('/api/admin/newsletter/sync', { method: 'POST', token: admin, json: {} }));
    expect(res.status).toBe(200);
    expect(res.body.listId).toBe(9521056);
    const request = sent.find((item) => item.url.includes('/import-contacts'));
    expect(request?.url).toContain('/lists/9521056/import-contacts');
  });

  it('can remove the saved token again', async () => {
    const res = await withoutCakemail(() =>
      call('/api/admin/settings/automations/cakemail', { method: 'PATCH', token: admin, json: { token: null } }),
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toMatchObject({ cakemailToken: false, tokenSource: 'none' });

    const status = await withoutCakemail(() => call('/api/admin/settings/automations', { token: admin }));
    expect(status.body.status.tokenSource).toBe('none');
  });
});

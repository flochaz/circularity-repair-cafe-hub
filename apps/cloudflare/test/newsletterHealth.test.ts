// List health: find non-openers with Cakemail's own filters, preview them,
// and unsubscribe only the chosen addresses.
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, freshHub, setUpHub } from './helpers.js';

let admin = '';

beforeAll(async () => {
  await freshHub();
  admin = (await setUpHub()).token;
});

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

function cakemail() {
  const sent: Array<{ url: string; method: string; body: any; auth: string | null }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    let body: any = null;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null;
    } catch {
      body = null;
    }
    sent.push({ url: url.toString(), method, body, auth: headers.get('Authorization') });

    if (url.pathname === '/reports/lists/9524050') {
      return Response.json({
        data: {
          active_contacts: 520,
          pending_contacts: 0,
          unsubscribed_contacts: 5,
          invalid_contacts: 0,
          deleted_contacts: 0,
          open_rate: 45,
          click_rate: 5,
        },
      });
    }
    if (url.pathname === '/campaigns') {
      return Response.json({
        data: [{ id: 77, name: 'Autumn news', status: 'delivered', scheduled_for: 1700000000000 }],
      });
    }
    if (url.pathname === '/reports/campaigns/77') {
      return Response.json({
        data: { sent_emails: 500, unique_opens: 200, unique_clicks: 20, unsubscribes: 3, open_rate: 40 },
      });
    }
    if (url.pathname === '/lists/9524050/contacts') {
      return Response.json({
        pagination: { page: 1, per_page: 100, count: 120 },
        data: [
          { id: 1, email: 'old@example.org', status: 'active', subscribed_on: 1600000000000 },
          { id: 2, email: 'older@example.org', status: 'active', subscribed_on: 1500000000000 },
        ],
      });
    }
    if (url.pathname === '/lists/9524050/import-contacts') {
      return Response.json({ id: [1], imported: true }, { status: 201 });
    }
    return Response.json({ ok: true });
  });
  return sent;
}

afterEach(() => vi.restoreAllMocks());

describe('newsletter list health', () => {
  it('shows the list size and how many places are left', async () => {
    const sent = cakemail();
    const res = await withCakemail(() => call('/api/admin/newsletter/health', { token: admin }));
    expect(res.status).toBe(200);
    expect(res.body.list.activeContacts).toBe(520);
    expect(res.body.campaigns[0]).toMatchObject({ id: 77, name: 'Autumn news' });
    expect(res.body).toMatchObject({ planLimit: 500, reserve: 30, target: 470, room: 0, needToRemove: 50 });
    expect(sent.some((item) => item.url.includes('/reports/lists/9524050'))).toBe(true);
    expect(sent.some((item) => item.url.includes('/campaigns'))).toBe(true);
  });

  it('finds contacts who were sent the campaign but did not open it', async () => {
    const sent = cakemail();
    const res = await withCakemail(() =>
      call('/api/admin/newsletter/health/preview?campaignId=77&mode=notopen', { token: admin }),
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(120);
    expect(res.body.sample[0].email).toBe('old@example.org');
    expect(res.body.stats.openRate).toBe(40);

    const request = sent.find((item) => item.url.includes('/lists/9524050/contacts'));
    const url = new URL(request!.url);
    expect(JSON.parse(url.searchParams.get('json')!)).toEqual({
      and: [{ sent: { campaign: '77' } }, { notopen: { campaign: '77' } }],
    });
    expect(url.searchParams.get('sort')).toBe('+subscribed_on');
  });

  it('can look for contacts with no opens or clicks over a period', async () => {
    const sent = cakemail();
    const res = await withCakemail(() =>
      call('/api/admin/newsletter/health/preview?campaignId=77&mode=notengaged&months=6', { token: admin }),
    );
    expect(res.status).toBe(200);
    const request = sent.find((item) => item.url.includes('/lists/9524050/contacts'));
    const url = new URL(request!.url);
    expect(JSON.parse(url.searchParams.get('json')!)).toEqual({
      and: [
        { sent: { mailings: 'PAST(6 month)' } },
        { notengaged: { mailings: 'PAST(6 month)' } },
      ],
    });
  });

  it('unsubscribes only the chosen addresses, without deleting anything', async () => {
    const sent = cakemail();
    const res = await withCakemail(() =>
      call('/api/admin/newsletter/health/unsubscribe', {
        method: 'POST',
        token: admin,
        json: { emails: ['old@example.org', 'OLD@example.org'] },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ pushed: 1, imported: 1, errors: [] });
    const request = sent.find((item) => item.method === 'POST' && item.url.includes('/import-contacts'));
    expect(request?.body).toMatchObject({
      contacts: [{ email: 'old@example.org' }],
      import_to: 'unsubscribed',
      resubscribe: false,
      remove_tags: false,
      remove_interests: false,
    });
  });

  it('exports the matching addresses as a CSV', async () => {
    cakemail();
    const res = await withCakemail(() =>
      call('/api/admin/newsletter/health/export.csv?campaignId=77&mode=notopen', { token: admin }),
    );
    expect(res.status).toBe(200);
    const text = await res.raw.text();
    expect(text).toContain('email,subscribed_on,status');
    expect(text).toContain('old@example.org');
  });

  it('asks for a Cakemail connection when there is none', async () => {
    const res = await withoutCakemail(() => call('/api/admin/newsletter/health', { token: admin }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('newsletter/not_configured');
  });

  it('keeps the list-health routes to admins', async () => {
    expect((await call('/api/admin/newsletter/health')).status).toBe(401);
    expect((await call('/api/admin/newsletter/health/preview?campaignId=77')).status).toBe(401);
    expect((await call('/api/admin/newsletter/health/unsubscribe', { method: 'POST', json: { emails: [] } })).status).toBe(401);
  });
});

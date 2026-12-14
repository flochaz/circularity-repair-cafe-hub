// An item paused "coming back with a part" can be added to a later session as
// a linked follow-up job. The original stays in its own session; the new one
// is a normal queued repair. Statistics can then count how the return ended.
// See migrations/0021_returning_jobs.ts.
import { beforeAll, describe, expect, it } from 'vitest';
import { call, freshHub, setUpHub } from './helpers.js';

beforeAll(freshHub);

describe('items returning from a previous session', () => {
  let admin = '';
  let repairer = '';
  let firstEventId = '';
  let kettleOriginal = '';
  let lampOriginal = '';
  let kettleNew = '';
  let lampNew = '';

  beforeAll(async () => {
    admin = (await setUpHub()).token;
    const venueId = (await call('/api/admin/venues', { token: admin })).body[0].id;
    const past = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const first = await call('/api/admin/events', {
      token: admin,
      json: { name: 'Earlier session', venueId, date: past, startTime: '10:00', endTime: '13:00', isPublished: true },
    });
    firstEventId = first.body.id;
    await call(`/api/admin/events/${firstEventId}/activate`, { method: 'POST', token: admin });

    const user = await call('/api/admin/users', {
      token: admin,
      json: { email: 'returning@example.org', displayName: 'Rita Returner', role: 'repairer' },
    });
    repairer = (await call(`/api/auth/reset/${user.body.resetToken}`, { json: { password: 'Soldering1Iron' } })).body
      .accessToken;

    const kettle = await call('/api/repairer/checkin', {
      token: repairer,
      json: {
        itemDescription: 'Kettle',
        faultDescription: 'Dead element',
        customerName: 'Mona Visitor',
        customerContact: '0600000000',
        gdprConsent: true,
      },
    });
    kettleOriginal = kettle.body.id;
    await call(`/api/repairer/jobs/${kettleOriginal}/accept`, { method: 'PATCH', token: repairer });
    const pausedKettle = await call(`/api/repairer/jobs/${kettleOriginal}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'awaiting_return', outcomeNotes: 'New element' },
    });
    expect(pausedKettle.body.status).toBe('awaiting_return');

    const lamp = await call('/api/repairer/checkin', {
      token: repairer,
      json: { itemDescription: 'Lamp', faultDescription: 'Broken switch' },
    });
    lampOriginal = lamp.body.id;
    await call(`/api/repairer/jobs/${lampOriginal}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'awaiting_return', outcomeNotes: 'Switch' },
    });

    await call(`/api/admin/events/${firstEventId}/complete`, { method: 'POST', token: admin });

    const today = new Date().toISOString().slice(0, 10);
    const second = await call('/api/admin/events', {
      token: admin,
      json: { name: 'Today', venueId, date: today, startTime: '10:00', endTime: '13:00', isPublished: true },
    });
    await call(`/api/admin/events/${second.body.id}/activate`, { method: 'POST', token: admin });
  });

  it('lists items paused in an earlier session, with the part needed', async () => {
    const list = await call('/api/repairer/returning', { token: repairer });
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: any) => i.id).sort()).toEqual([kettleOriginal, lampOriginal].sort());
    const kettle = list.body.items.find((i: any) => i.id === kettleOriginal);
    expect(kettle.outcomeNotes).toBe('New element');
    expect(kettle.customerName).toBe('Mona Visitor');

    // The earlier session still says both items are waiting for a part.
    const earlier = await call(`/api/public/events/${firstEventId}`);
    expect(earlier.body.stats.awaitingReturnCount).toBe(2);
  });

  it('does not offer an item paused in the current session', async () => {
    const job = await call('/api/repairer/checkin', {
      token: repairer,
      json: { itemDescription: 'Radio', faultDescription: 'Dead' },
    });
    await call(`/api/repairer/jobs/${job.body.id}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'awaiting_return', outcomeNotes: 'Aerial' },
    });

    const list = await call('/api/repairer/returning', { token: repairer });
    expect(list.body.items.some((i: any) => i.id === job.body.id)).toBe(false);

    const refused = await call(`/api/repairer/returning/${job.body.id}/import`, {
      method: 'POST',
      token: repairer,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('returning/current_event');
  });

  it('adds a returning item to the active queue as a linked copy', async () => {
    const imported = await call(`/api/repairer/returning/${kettleOriginal}/import`, {
      method: 'POST',
      token: repairer,
    });
    expect(imported.status).toBe(200);
    kettleNew = imported.body.id;
    expect(imported.body.jobNumber).toMatch(/^\d{4}-\d{4}$/);

    const active = await call('/api/repairer/active-event', { token: repairer });
    const job = active.body.jobs.find((j: any) => j.id === kettleNew);
    expect(job).toBeTruthy();
    expect(job.status).toBe('waiting');
    expect(job.previousJobId).toBe(kettleOriginal);
    expect(job.itemDescription).toBe('Kettle');
    expect(job.customerName).toBe('Mona Visitor');
    expect(job.cardNumber).toBeNull();
    // The lamp is still available to bring in.
    expect(active.body.returningCount).toBe(1);

    const detail = await call(`/api/repairer/jobs/${kettleNew}`, { token: repairer });
    const original = await call(`/api/repairer/jobs/${kettleOriginal}`, { token: repairer });
    expect(detail.body.previousJob.jobNumber).toBe(original.body.job.jobNumber);
    expect(detail.body.previousJob.outcomeNotes).toBe('New element');
    expect(original.body.followUpJob.id).toBe(kettleNew);
    // The earlier attempt is closed, so its tracking link no longer says the
    // visitor is still coming back.
    expect(original.body.job.status).toBe('returned');
  });

  it('refuses a second import of the same original', async () => {
    const again = await call(`/api/repairer/returning/${kettleOriginal}/import`, {
      method: 'POST',
      token: repairer,
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('returning/already_imported');

    const list = await call('/api/repairer/returning', { token: repairer });
    expect(list.body.items.some((i: any) => i.id === kettleOriginal)).toBe(false);
  });

  it('reports how returning items ended', async () => {
    const imported = await call(`/api/repairer/returning/${lampOriginal}/import`, {
      method: 'POST',
      token: repairer,
    });
    expect(imported.status).toBe(200);
    lampNew = imported.body.id;

    await call(`/api/repairer/jobs/${kettleNew}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'completed' },
    });
    await call(`/api/repairer/jobs/${lampNew}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'cannot_repair' },
    });

    const overview = await call('/api/admin/stats/overview?range=all', { token: admin });
    expect(overview.body.standbyCount).toBe(2);
    expect(overview.body.standbyFixedCount).toBe(1);
    expect(overview.body.standbyNotFixedCount).toBe(1);
    expect(overview.body.standbyOpenCount).toBe(0);

    // Once carried forward, the earlier session no longer claims they are
    // still waiting for a part.
    const earlier = await call(`/api/public/events/${firstEventId}`);
    expect(earlier.body.stats.awaitingReturnCount).toBe(0);
  });
});

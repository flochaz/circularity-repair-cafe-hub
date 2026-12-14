// Visitor insights: the city, how they heard about the cafe, roughly when the
// item was bought, how hard the repair was, and who entered the form.
// See migrations/0022_visitor_insights.ts.
import { beforeAll, describe, expect, it } from 'vitest';
import { call, freshHub, setUpHub } from './helpers.js';

beforeAll(freshHub);

describe('visitor insights', () => {
  let admin = '';
  let repairer = '';
  let repairerId = '';
  let eventId = '';
  let checkInToken = '';
  let publicJobId = '';
  let staffJobId = '';

  beforeAll(async () => {
    admin = (await setUpHub()).token;
    const venueId = (await call('/api/admin/venues', { token: admin })).body[0].id;
    const date = new Date().toISOString().slice(0, 10);
    const event = await call('/api/admin/events', {
      token: admin,
      json: { name: 'Saturday session', venueId, date, startTime: '10:00', endTime: '13:00', isPublished: true },
    });
    eventId = event.body.id;
    checkInToken = event.body.checkInToken;
    await call(`/api/admin/events/${eventId}/activate`, { method: 'POST', token: admin });

    const user = await call('/api/admin/users', {
      token: admin,
      json: { email: 'insight@example.org', displayName: 'Ines Insight', role: 'repairer' },
    });
    repairerId = user.body.user.id;
    repairer = (await call(`/api/auth/reset/${user.body.resetToken}`, { json: { password: 'Soldering1Iron' } })).body
      .accessToken;
  });

  it('keeps the city, how they heard and the purchase year from a public check-in', async () => {
    const res = await call(`/api/checkin/${checkInToken}/jobs`, {
      json: {
        customerName: 'Sam Visitor',
        customerCity: 'Nice',
        referralSource: 'word_of_mouth',
        gdprConsent: true,
        itemDescription: 'Kettle',
        faultDescription: 'No power',
        purchaseYear: 2018,
      },
    });
    expect(res.status).toBe(200);
    publicJobId = res.body.id;

    const stored = await call(`/api/admin/repairs/${publicJobId}`, { token: admin });
    expect(stored.body.job.customerCity).toBe('Nice');
    expect(stored.body.job.referralSource).toBe('word_of_mouth');
    expect(stored.body.job.purchaseYear).toBe(2018);
    // The visitor checked this one in themselves.
    expect(stored.body.job.createdById).toBeNull();
  });

  it('records who entered a staff check-in, and accepts corrections to the new fields', async () => {
    const res = await call('/api/repairer/checkin', {
      token: repairer,
      json: {
        customerName: 'Ada Lovelace',
        customerCity: '  nice ',
        referralSource: 'poster',
        gdprConsent: true,
        itemDescription: 'Lamp',
        faultDescription: 'Broken switch',
        purchaseYear: 2015,
      },
    });
    expect(res.status).toBe(200);
    staffJobId = res.body.id;

    let stored = await call(`/api/admin/repairs/${staffJobId}`, { token: admin });
    expect(stored.body.job.createdById).toBe(repairerId);
    expect(stored.body.job.customerCity).toBe('nice');
    expect(stored.body.job.referralSource).toBe('poster');
    expect(stored.body.job.purchaseYear).toBe(2015);

    const edited = await call(`/api/repairer/jobs/${staffJobId}`, {
      method: 'PATCH',
      token: repairer,
      json: {
        itemDescription: 'Lamp',
        faultDescription: 'Broken switch',
        customerCity: 'Nice',
        referralSource: 'social_media',
        purchaseYear: 2016,
      },
    });
    expect(edited.status).toBe(200);
    stored = await call(`/api/admin/repairs/${staffJobId}`, { token: admin });
    expect(stored.body.job.customerCity).toBe('Nice');
    expect(stored.body.job.referralSource).toBe('social_media');
    expect(stored.body.job.purchaseYear).toBe(2016);
  });

  it('records the repair difficulty when the repairer finishes', async () => {
    await call(`/api/repairer/jobs/${staffJobId}/accept`, { method: 'PATCH', token: repairer });
    const done = await call(`/api/repairer/jobs/${staffJobId}/complete`, {
      method: 'PATCH',
      token: repairer,
      json: { outcome: 'completed', repairDifficulty: 'hard' },
    });
    expect(done.status).toBe(200);
    expect(done.body.repairDifficulty).toBe('hard');

    const detail = await call(`/api/repairer/jobs/${staffJobId}`, { token: repairer });
    expect(detail.body.job.repairDifficulty).toBe('hard');
  });

  it('shows who entered each repair in the session report', async () => {
    const stats = await call(`/api/admin/stats/events/${eventId}`, { token: admin });
    expect(stats.status).toBe(200);
    const publicRow = stats.body.jobs.find((j: any) => j.id === publicJobId);
    const staffRow = stats.body.jobs.find((j: any) => j.id === staffJobId);
    expect(publicRow.createdByName).toBeNull();
    expect(staffRow.createdByName).toBe('Ines Insight');
  });

  it('groups cities and referral answers in the audience statistics', async () => {
    const audience = await call('/api/admin/stats/audience?range=all', { token: admin });
    expect(audience.status).toBe(200);
    expect(audience.body.total).toBe(2);
    const nice = audience.body.cities.find((c: any) => c.city.toLowerCase() === 'nice');
    expect(nice.count).toBe(2);
    expect(audience.body.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'word_of_mouth', count: 1 }),
        expect.objectContaining({ source: 'social_media', count: 1 }),
      ]),
    );
  });

  it('carries the pre-registration answers into the repair', async () => {
    // The first session has to be over before another can run.
    await call(`/api/admin/events/${eventId}/complete`, { method: 'POST', token: admin });
    await call('/api/admin/settings/preferences', {
      method: 'PATCH',
      token: admin,
      json: { preRegistrationEnabled: true },
    });

    const venueId = (await call('/api/admin/venues', { token: admin })).body[0].id;
    const future = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const event = await call('/api/admin/events', {
      token: admin,
      json: { name: 'Next week', venueId, date: future, startTime: '10:00', endTime: '13:00', isPublished: true },
    });

    const pre = await call(`/api/public/events/${event.body.id}/pre-register`, {
      json: {
        customerName: 'Priya',
        customerCity: 'Antibes',
        referralSource: 'newsletter',
        gdprConsent: true,
        itemDescription: 'Radio',
        faultDescription: 'Crackles',
        purchaseYear: 2010,
      },
    });
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);

    await call(`/api/admin/events/${event.body.id}/activate`, { method: 'POST', token: admin });
    const checked = await call(`/api/repairer/pre-registrations/${pre.body.id}/check-in`, {
      method: 'POST',
      token: repairer,
    });
    expect(checked.status).toBe(200);

    const stored = await call(`/api/admin/repairs/${checked.body.id}`, { token: admin });
    expect(stored.body.job.customerCity).toBe('Antibes');
    expect(stored.body.job.referralSource).toBe('newsletter');
    expect(stored.body.job.purchaseYear).toBe(2010);
    expect(stored.body.job.createdById).toBe(repairerId);
  });
});

import type { App } from '../../lib/router.js';
import { readAutomationSettings } from '@circularity/shared';
import { db } from '../../db/index.js';
import { cafes } from '../../db/schema.js';
import { audit } from '../../utils/audit.js';
import {
  CakemailError,
  cakemailConfig,
  cakemailConfigured,
  getCakemailCampaignStats,
  getCakemailListStats,
  listCakemailCampaigns,
  listCakemailContacts,
  unsubscribeCakemailContacts,
} from '../../services/cakemail.js';
import { lastNewsletterPush, optedInContacts, pushNewsletter } from '../../services/newsletter.js';

// =============================================================================
//  Newsletter subscribers
//  ---------------------------------------------------------------------------
//  Yapla Newsletters is Cakemail underneath. The cafe can either download a
//  CSV and paste it into the import screen, or let the hub add the addresses
//  directly when it has a Cakemail personal access token.
//
//  Only people who explicitly ticked the newsletter box are included. The
//  address is de-duplicated (one person may have brought several items, or come
//  back on another day), and the optional `since` keeps an export to the people
//  who opted in after a given date.
// =============================================================================

function parseSince(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = new Date(`${value}T00:00:00`).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export async function adminNewsletterRoutes(app: App): Promise<void> {
  app.get('/api/admin/newsletter', async (request) => {
    const query = request.query as { since?: string };
    const sinceMs = parseSince(query.since);
    const rows = await optedInContacts(sinceMs);
    // The push always sends everyone, so the button needs the unfiltered count.
    const totalCount = sinceMs !== null ? (await optedInContacts(null)).length : rows.length;
    const last = rows.reduce((latest, row) => Math.max(latest, row.at ?? 0), 0);
    const config = await cakemailConfig();
    return {
      count: rows.length,
      totalCount,
      since: sinceMs !== null ? query.since : null,
      lastOptInAt: last > 0 ? last : null,
      /** True when the cafe has set a Cakemail token and list. */
      configured: Boolean(config),
      /** The list the hub will send to. Shown on the page to avoid a mix-up. */
      listId: config?.listId ?? null,
      lastPush: await lastNewsletterPush(),
    };
  });

  app.get('/api/admin/newsletter/export.csv', async (request, reply) => {
    const query = request.query as { since?: string };
    const rows = await optedInContacts(parseSince(query.since));
    // Yapla's importer wants a first `email` column and one column per contact
    // group. This is the group the cafe keeps its subscribers in.
    const lines = ['email,Newsletter', ...rows.map((row) => `${row.email},yes`)];
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="newsletter.csv"');
    return '\uFEFF' + lines.join('\n') + '\n';
  });

  /**
   * Add everyone who opted in to the Cakemail list. This is the catch-up
   * action; ending a session also pushes that session automatically.
   */
  // ── List health: make room for new subscribers ──────────────────────
  // Cakemail can select contacts by campaign activity, so we ask it for
  // "sent but not opened" rather than downloading every log entry.

  function campaignId(value: unknown): number | null {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  function months(value: unknown): number {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 24 ? n : 6;
  }

  function healthFilter(mode: 'notopen' | 'notengaged', id: number, period: number): unknown {
    if (mode === 'notengaged') {
      return {
        and: [
          { sent: { mailings: `PAST(${period} month)` } },
          { notengaged: { mailings: `PAST(${period} month)` } },
        ],
      };
    }
    return {
      and: [{ sent: { campaign: String(id) } }, { notopen: { campaign: String(id) } }],
    };
  }

  app.get('/api/admin/newsletter/health', async (request, reply) => {
    const config = await cakemailConfig();
    if (!config) {
      reply.code(400).send({ error: 'Cakemail is not set up', code: 'newsletter/not_configured' });
      return;
    }
    try {
      const [stats, campaigns, cafeRows] = await Promise.all([
        getCakemailListStats(config.listId),
        listCakemailCampaigns(config.listId),
        db.select({ automations: cafes.automations }).from(cafes).limit(1),
      ]);
      const settings = readAutomationSettings(cafeRows[0]?.automations);
      const target = Math.max(0, settings.newsletterPlanLimit - settings.newsletterReserve);
      return {
        list: stats,
        campaigns,
        planLimit: settings.newsletterPlanLimit,
        reserve: settings.newsletterReserve,
        target,
        room: Math.max(0, settings.newsletterPlanLimit - stats.activeContacts),
        needToRemove: Math.max(0, stats.activeContacts - target),
      };
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not read the Cakemail list';
      reply.code(502).send({ error: message, code: 'newsletter/health_failed' });
    }
  });

  app.get('/api/admin/newsletter/health/preview', async (request, reply) => {
    const query = request.query as { campaignId?: string; mode?: string; months?: string };
    const id = campaignId(query.campaignId);
    if (!id) {
      reply.code(400).send({ error: 'Choose a campaign first', code: 'newsletter/campaign_required' });
      return;
    }
    const mode = query.mode === 'notengaged' ? 'notengaged' : 'notopen';
    const period = months(query.months);
    try {
      const [stats, page] = await Promise.all([
        getCakemailCampaignStats(id),
        listCakemailContacts(healthFilter(mode, id, period), { perPage: 100 }),
      ]);
      return { mode, campaignId: id, months: period, total: page.count, sample: page.contacts, stats };
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not read the contacts';
      reply.code(502).send({ error: message, code: 'newsletter/preview_failed' });
    }
  });

  app.get('/api/admin/newsletter/health/export.csv', async (request, reply) => {
    const query = request.query as { campaignId?: string; mode?: string; months?: string };
    const id = campaignId(query.campaignId);
    if (!id) {
      reply.code(400).send({ error: 'Choose a campaign first', code: 'newsletter/campaign_required' });
      return;
    }
    const mode = query.mode === 'notengaged' ? 'notengaged' : 'notopen';
    const period = months(query.months);
    try {
      const filter = healthFilter(mode, id, period);
      const seen = new Set<string>();
      const rows: Array<{ email: string; subscribedOn: number | null; status: string }> = [];
      // 20 pages of 100 is enough for a 500-contact list, and stays well under
      // the free Worker subrequest limit.
      for (let page = 1; page <= 20; page++) {
        const result = await listCakemailContacts(filter, { page, perPage: 100 });
        for (const contact of result.contacts) {
          if (!contact.email || seen.has(contact.email.toLowerCase())) continue;
          seen.add(contact.email.toLowerCase());
          rows.push({ email: contact.email, subscribedOn: contact.subscribedOn, status: contact.status });
        }
        if (result.contacts.length < 100) break;
      }
      const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
      const lines = ['email,subscribed_on,status', ...rows.map((row) => {
        const date = row.subscribedOn ? new Date(row.subscribedOn).toISOString().slice(0, 10) : '';
        return [quote(row.email), date, quote(row.status)].join(',');
      })];
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="newsletter-candidates-${id}.csv"`);
      return '\uFEFF' + lines.join('\n') + '\n';
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not export the contacts';
      reply.code(502).send({ error: message, code: 'newsletter/export_failed' });
    }
  });

  app.post('/api/admin/newsletter/health/unsubscribe', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as { emails?: unknown };
    if (!Array.isArray(body.emails)) {
      reply.code(400).send({ error: 'Choose at least one contact', code: 'validation/failed' });
      return;
    }
    const emails = [
      ...new Set(
        body.emails
          .filter((email): email is string => typeof email === 'string')
          .map((email) => email.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (emails.length === 0) {
      reply.code(400).send({ error: 'Choose at least one contact', code: 'validation/failed' });
      return;
    }
    if (emails.length > 1000) {
      reply.code(400).send({ error: 'Unsubscribe at most 1000 contacts at a time', code: 'validation/failed' });
      return;
    }
    try {
      const result = await unsubscribeCakemailContacts(emails);
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'newsletter.unsubscribed_no_open',
        entityType: 'newsletter',
        metadata: { requested: emails.length, imported: result.imported, errors: result.errors.length },
      });
      return result;
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not unsubscribe the contacts';
      reply.code(502).send({ error: message, code: 'newsletter/unsubscribe_failed' });
    }
  });

  app.post('/api/admin/newsletter/sync', async (request, reply) => {
    const me = request.auth!;
    if (!(await cakemailConfigured())) {
      reply.code(400).send({
        error: 'Cakemail is not set up. Add CAKEMAIL_TOKEN and CAKEMAIL_LIST_ID in Cloudflare first.',
        code: 'newsletter/not_configured',
      });
      return;
    }

    try {
      const result = await pushNewsletter(null);
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'newsletter.pushed',
        entityType: 'newsletter',
        metadata: {
          listId: result.listId,
          pushed: result.pushed,
          imported: result.imported,
          errors: result.errors.length,
        },
      });
      return result;
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not reach Cakemail';
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'newsletter.push_failed',
        entityType: 'newsletter',
        metadata: { message },
      });
      reply.code(502).send({ error: message, code: 'newsletter/push_failed' });
    }
  });
}

import type { App } from '../../lib/router.js';
import { db } from '../../db/index.js';
import { cafeGallery, cafes, users } from '../../db/schema.js';
import {
  ANALYTICS_PROVIDERS,
  activeAnalytics,
  automationSettingsSchema,
  cafeSettingsSchema,
  cleanQwaEvents,
  cleanSiteDomain,
  readAutomationSettings,
} from '@circularity/shared';
import { asc, eq } from 'drizzle-orm';
import { audit } from '../../utils/audit.js';
import { saveValidatedImage, deleteImage } from '../../services/imageUpload.js';
import { findOurs, getNetwork, resolveSlugs, searchNetwork, slugFromLink } from '../../services/repairCafeNetwork.js';
import { CakemailError, listCakemailSenders } from '../../services/cakemail.js';
import { readCakemailSettings, saveCakemailSettings } from '../../services/cakemailSettings.js';
import { InviteError, sendVolunteerInviteTest } from '../../services/invites.js';

/** The most neighbouring cafes a cafe may put on its home page. */
const MAX_LOCAL_CAFES = 10;

/**
 * Reduce whatever an admin pasted to a bare repaircafe.org slug.
 * Accepts a full page address or the slug on its own. Returns null when the
 * field is empty, which clears the setting.
 */
function normaliseRepaircafeSlug(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const fromLink = slugFromLink(raw);
  if (fromLink) return fromLink;
  // Not a link, so treat it as a slug. Drop anything that is not a plausible
  // slug character so a stray paste cannot reach the matcher.
  const slug = raw.replace(/^\/+|\/+$/g, '').toLowerCase();
  return /^[a-z0-9à-ſ._-]+$/.test(slug) ? slug : null;
}

export async function adminSettingsRoutes(app: App): Promise<void> {
  app.get('/api/admin/settings', async () => {
    const [cafe] = await db.select().from(cafes).limit(1);
    return cafe;
  });

  app.patch('/api/admin/settings', async (request, reply) => {
    const me = request.auth!;
    const parsed = cafeSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const update: any = { updatedAt: new Date() };
    for (const k of ['name', 'tagline', 'description', 'websiteUrl', 'publicUrl', 'contactEmail', 'address', 'socialLinks', 'primaryColor', 'accentColor', 'headingFont', 'bodyFont', 'donateUrl']) {
      if ((data as any)[k] !== undefined) update[k] = (data as any)[k] === '' ? null : (data as any)[k];
    }
    // Admins can paste the whole repaircafe.org page address. Store just the
    // slug, which is what the directory data matches on.
    if (data.repaircafeSlug !== undefined) {
      update.repaircafeSlug = normaliseRepaircafeSlug(data.repaircafeSlug);
    }
    if (data.ordsCountry !== undefined) {
      update.ordsCountry = data.ordsCountry ? data.ordsCountry.toUpperCase() : null;
    }
    const [updated] = await db.update(cafes).set(update).where(eq(cafes.id, cafe.id)).returning();
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.updated', entityType: 'cafe', entityId: cafe.id });
    return updated;
  });

  app.patch('/api/admin/settings/preferences', async (request, reply) => {
    const me = request.auth!;
    const body = request.body as {
      allowSkipPhoto?: boolean;
      enableContactField?: boolean;
      dataRetentionDays?: number;
      patTestingEnabled?: boolean;
      preRegistrationEnabled?: boolean;
      weighItemsEnabled?: boolean;
      askFirstVisitEnabled?: boolean;
      askSatisfactionEnabled?: boolean;
      askDonationEnabled?: boolean;
      cardNumbersEnabled?: boolean;
    };
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const update: any = { updatedAt: new Date() };
    if (typeof body.allowSkipPhoto === 'boolean') update.allowSkipPhoto = body.allowSkipPhoto;
    if (typeof body.enableContactField === 'boolean') update.enableContactField = body.enableContactField;
    if (typeof body.dataRetentionDays === 'number' && body.dataRetentionDays > 0) update.dataRetentionDays = body.dataRetentionDays;
    if (typeof body.patTestingEnabled === 'boolean') update.patTestingEnabled = body.patTestingEnabled;
    if (typeof body.preRegistrationEnabled === 'boolean') update.preRegistrationEnabled = body.preRegistrationEnabled;
    if (typeof body.weighItemsEnabled === 'boolean') update.weighItemsEnabled = body.weighItemsEnabled;
    if (typeof body.askFirstVisitEnabled === 'boolean') update.askFirstVisitEnabled = body.askFirstVisitEnabled;
    if (typeof body.askSatisfactionEnabled === 'boolean') update.askSatisfactionEnabled = body.askSatisfactionEnabled;
    if (typeof body.askDonationEnabled === 'boolean') update.askDonationEnabled = body.askDonationEnabled;
    if (typeof body.cardNumbersEnabled === 'boolean') update.cardNumbersEnabled = body.cardNumbersEnabled;
    const [updated] = await db.update(cafes).set(update).where(eq(cafes.id, cafe.id)).returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.preferences_updated',
      entityType: 'cafe',
      entityId: cafe.id,
      metadata: { patTesting: updated?.patTestingEnabled ?? null, preRegistration: updated?.preRegistrationEnabled ?? null },
    });
    return updated;
  });

  // ─────────────────────────── Automations ───────────────────────────
  // The settings for emails and newsletters the hub sends by itself. Normal
  // choices live on the cafe row. The Cakemail token is write-only and lives
  // in hub_meta, encrypted, so a settings read never returns it and a backup
  // does not carry it.
  app.get('/api/admin/settings/automations', async (request, reply) => {
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const settings = readAutomationSettings(cafe.automations);
    const cakemail = await readCakemailSettings();
    const people = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.isActive, true));
    return {
      settings,
      status: {
        cakemailToken: Boolean(cakemail.token),
        tokenSource: cakemail.tokenSource,
        tokenUnreadable: cakemail.tokenUnreadable,
        newsletterListId: cakemail.listId,
        listIdSource: cakemail.listIdSource,
        accountId: cakemail.accountId,
        accountIdSource: cakemail.accountIdSource,
        emailReady: Boolean(cakemail.token && settings.inviteSenderId),
        publicUrl: cafe.publicUrl,
        activeVolunteers: people.length,
        repairers: people.filter((person) => person.role === 'repairer').length,
      },
    };
  });

  /**
   * Save the Cakemail connection. The token is write-only: it is accepted here
   * and never returned by the read route. An empty token clears the saved one,
   * and the Worker variable is used again if it is set.
   */
  app.patch('/api/admin/settings/automations/cakemail', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as { token?: unknown; listId?: unknown; accountId?: unknown };
    if (body.token !== undefined && body.token !== null && typeof body.token !== 'string') {
      reply.code(400).send({ error: 'The token must be text', code: 'validation/failed' });
      return;
    }
    const token = typeof body.token === 'string' ? body.token.trim() : body.token === null ? null : undefined;
    if (token && (token.length < 8 || token.length > 1000)) {
      reply.code(400).send({ error: 'That does not look like a Cakemail token', code: 'validation/failed' });
      return;
    }
    let listId: number | null | undefined;
    if (body.listId !== undefined) {
      if (body.listId === null || body.listId === '') {
        listId = null;
      } else {
        const n = typeof body.listId === 'number' ? body.listId : Number(body.listId);
        if (!Number.isSafeInteger(n) || n <= 0) {
          reply.code(400).send({ error: 'The list id must be a whole number above zero', code: 'validation/failed' });
          return;
        }
        listId = n;
      }
    }
    let accountId: number | null | undefined;
    if (body.accountId !== undefined) {
      if (body.accountId === null || body.accountId === '') {
        accountId = null;
      } else {
        const n = typeof body.accountId === 'number' ? body.accountId : Number(body.accountId);
        if (!Number.isSafeInteger(n) || n <= 0) {
          reply.code(400).send({ error: 'The account id must be a whole number above zero', code: 'validation/failed' });
          return;
        }
        accountId = n;
      }
    }

    await saveCakemailSettings({ token, listId, accountId });
    const now = await readCakemailSettings();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.cakemail_updated',
      entityType: 'cafe',
      metadata: {
        tokenChanged: token !== undefined,
        tokenSource: now.tokenSource,
        listId: now.listId,
        accountId: now.accountId,
      },
    });
    return {
      status: {
        cakemailToken: Boolean(now.token),
        tokenSource: now.tokenSource,
        tokenUnreadable: now.tokenUnreadable,
        newsletterListId: now.listId,
        listIdSource: now.listIdSource,
        accountId: now.accountId,
        accountIdSource: now.accountIdSource,
      },
    };
  });

  app.patch('/api/admin/settings/automations', async (request, reply) => {
    const me = request.auth!;
    const parsed = automationSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const [updated] = await db
      .update(cafes)
      .set({ automations: parsed.data, updatedAt: new Date() })
      .where(eq(cafes.id, cafe.id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.automations_updated',
      entityType: 'cafe',
      entityId: cafe.id,
      metadata: {
        inviteOnCreate: parsed.data.inviteOnCreate,
        inviteAudience: parsed.data.inviteAudience,
        newsletterOnEnd: parsed.data.newsletterOnEnd,
      },
    });
    return { settings: readAutomationSettings(updated?.automations) };
  });

  app.get('/api/admin/settings/automations/senders', async (request, reply) => {
    try {
      return { senders: await listCakemailSenders() };
    } catch (err) {
      const message = err instanceof CakemailError ? err.message : 'Could not reach Cakemail';
      reply.code(502).send({ error: message, code: 'automations/senders_failed' });
    }
  });

  app.post('/api/admin/settings/automations/test', async (request, reply) => {
    const me = request.auth!;
    try {
      const result = await sendVolunteerInviteTest(me.email, me.displayName);
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: result.sent ? 'automation.test_email_sent' : 'automation.test_email_failed',
        entityType: 'cafe',
        metadata: {
          to: me.email,
          emailId: result.emailId,
          status: result.status,
          error: result.error,
        },
      });
      return result;
    } catch (err) {
      if (err instanceof InviteError) {
        await audit({
          request,
          actorId: me.sub,
          actorType: me.role,
          action: 'automation.test_email_failed',
          entityType: 'cafe',
          metadata: { to: me.email, error: err.message },
        });
        reply.code(400).send({ error: err.message, code: err.code });
        return;
      }
      const message = err instanceof CakemailError ? err.message : 'Could not send the test email';
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'automation.test_email_failed',
        entityType: 'cafe',
        metadata: { to: me.email, error: message },
      });
      reply.code(502).send({ error: message, code: 'automations/test_failed' });
    }
  });

  // ─────────────────── Editable home-page content ───────────────────
  // Stored as a single JSONB blob on the cafes row so admins can reshape
  // sections without a schema migration. The public endpoint surfaces it
  // verbatim under `homePage`. We don't deeply validate the JSON here —
  // it's only writable by admins and the SPA renders known fields only.
  app.patch('/api/admin/settings/home-page', async (request, reply) => {
    const me = request.auth!;
    const body = request.body as { homePage?: unknown };
    if (!body || typeof body.homePage !== 'object' || body.homePage === null) {
      reply.code(400).send({ error: 'homePage must be an object', code: 'validation/failed' });
      return;
    }
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const [updated] = await db
      .update(cafes)
      .set({ homePage: body.homePage as any, updatedAt: new Date() })
      .where(eq(cafes.id, cafe.id))
      .returning();
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.home_page_updated', entityType: 'cafe', entityId: cafe.id });
    return updated;
  });

  // ──────────────────── Linux Repair Cafe ───────────────────────────
  // The switch that decides whether this cafe offers Linux help at all, plus
  // the wording of the page it turns on. Held together because an admin
  // setting one almost always wants the other.
  //
  // Like the home page, the wording is a single JSONB blob so sections can be
  // reshaped without a migration. It is only writable by admins and the pages
  // render known fields only, so it is not deeply validated here.
  app.patch('/api/admin/settings/linux', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as { linuxEnabled?: unknown; linuxPage?: unknown };
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (typeof body.linuxEnabled === 'boolean') update.linuxEnabled = body.linuxEnabled;
    if (body.linuxPage !== undefined) {
      if (typeof body.linuxPage !== 'object' || body.linuxPage === null || Array.isArray(body.linuxPage)) {
        reply.code(400).send({ error: 'linuxPage must be an object', code: 'validation/failed' });
        return;
      }
      update.linuxPage = body.linuxPage;
    }
    const [updated] = await db.update(cafes).set(update).where(eq(cafes.id, cafe.id)).returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.linux_updated',
      entityType: 'cafe',
      entityId: cafe.id,
      metadata: { enabled: updated?.linuxEnabled ?? null },
    });
    return updated;
  });

  // ────────────────── SEO + analytics settings ──────────────────────
  // All fields are optional. Which analytics script loads, if any, is decided
  // by activeAnalytics (packages/shared/src/analytics.ts): only the chosen
  // service, and only once its fields are filled in. The other service's
  // fields are kept, so an admin can switch back without typing them again.
  app.patch('/api/admin/settings/seo', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as {
      seoTitle?: string | null;
      seoDescription?: string | null;
      ogImageUrl?: string | null;
      faviconUrl?: string | null;
      analyticsProvider?: string | null;
      plausibleDomain?: string | null;
      plausibleSrc?: string | null;
      qwaSite?: string | null;
      qwaSrc?: string | null;
      qwaEvents?: unknown;
    };
    const [cafe] = await db.select().from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    if ('analyticsProvider' in body && body.analyticsProvider != null
      && !(ANALYTICS_PROVIDERS as readonly string[]).includes(body.analyticsProvider)) {
      reply.code(400).send({ error: 'Choose None, Plausible or Quick Web Analytics.', code: 'validation/failed' });
      return;
    }
    for (const k of ['plausibleSrc', 'qwaSrc'] as const) {
      const value = (body[k] ?? '').toString().trim();
      if (value && !/^https:\/\/[^\s"'<>]+$/i.test(value)) {
        reply.code(400).send({ error: 'The script URL must start with https://', code: 'validation/failed' });
        return;
      }
    }
    const update: any = { updatedAt: new Date() };
    for (const k of ['seoTitle', 'seoDescription', 'ogImageUrl', 'faviconUrl', 'plausibleDomain', 'plausibleSrc', 'qwaSrc']) {
      if (k in body) update[k] = ((body as any)[k] ?? '').toString().trim() || null;
    }
    if ('analyticsProvider' in body) update.analyticsProvider = body.analyticsProvider || null;
    if ('qwaSite' in body) update.qwaSite = cleanSiteDomain(body.qwaSite);
    if ('qwaEvents' in body) update.qwaEvents = cleanQwaEvents(body.qwaEvents);
    const [updated] = await db.update(cafes).set(update).where(eq(cafes.id, cafe.id)).returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.seo_updated',
      entityType: 'cafe',
      entityId: cafe.id,
      metadata: { analytics: activeAnalytics(updated) },
    });
    return updated;
  });

  // ─────────────── Neighbouring cafes we know and support ───────────
  // Search the mirrored repaircafe.org directory. With no search term you get
  // the closest cafes, which is what the page wants the moment it opens.
  // "Closest" is measured from this cafe's own pin in the directory, so it
  // needs the repaircafe.org page to be set under Settings, Cafe profile.
  app.get('/api/admin/local-cafes', async (request, reply) => {
    const query = request.query as { q?: string; limit?: string };
    const [cafe] = await db
      .select({ slug: cafes.repaircafeSlug, selected: cafes.localCafeSlugs })
      .from(cafes)
      .limit(1);
    const snapshot = await getNetwork();
    if (!snapshot) {
      reply.code(503).send({
        error: 'The Repair Café directory is not available right now',
        code: 'network/unavailable',
      });
      return;
    }
    const ours = findOurs(snapshot, cafe?.slug ?? null);
    const selected = cafe?.selected ?? [];
    return {
      // Where "near" is measured from, and whether we have one at all. The
      // page explains what to do when we do not.
      anchor: ours ? { name: ours.name, lat: ours.lat, lng: ours.lng } : null,
      max: MAX_LOCAL_CAFES,
      selected,
      // The chosen cafes always come back in full, even when a search term
      // hides them, so the page can show what is ticked without a second call.
      chosen: resolveSlugs(snapshot, selected, ours),
      results: searchNetwork(snapshot, {
        query: query.q,
        near: ours,
        excludeSlug: cafe?.slug ?? null,
        limit: Number(query.limit) || 25,
      }),
      directoryUpdatedAt: snapshot.fetchedAt,
    };
  });

  app.patch('/api/admin/settings/local-cafes', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as { slugs?: unknown };
    if (!Array.isArray(body.slugs)) {
      reply.code(400).send({ error: 'slugs must be an array', code: 'validation/failed' });
      return;
    }
    // Trim, drop blanks and duplicates, then cap. Saving more than the cap
    // would quietly produce a home page nobody designed.
    const slugs = Array.from(
      new Set(
        body.slugs
          .filter((s): s is string => typeof s === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    if (slugs.length > MAX_LOCAL_CAFES) {
      reply.code(400).send({
        error: `Choose up to ${MAX_LOCAL_CAFES} cafes`,
        code: 'local_cafes/too_many',
      });
      return;
    }
    const [cafe] = await db.select({ id: cafes.id }).from(cafes).limit(1);
    if (!cafe) {
      reply.code(404).send({ error: 'Cafe not initialized', code: 'cafe/missing' });
      return;
    }
    const [updated] = await db
      .update(cafes)
      .set({ localCafeSlugs: slugs, updatedAt: new Date() })
      .where(eq(cafes.id, cafe.id))
      .returning({ localCafeSlugs: cafes.localCafeSlugs });
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'cafe.local_cafes_updated',
      entityType: 'cafe',
      entityId: cafe.id,
      metadata: { count: slugs.length },
    });
    return { slugs: updated?.localCafeSlugs ?? slugs };
  });

  // ───────────────────────── Photo gallery ──────────────────────────
  app.get('/api/admin/gallery', async () => {
    return db
      .select({ id: cafeGallery.id, url: cafeGallery.filePath, caption: cafeGallery.caption, sortOrder: cafeGallery.sortOrder })
      .from(cafeGallery)
      .orderBy(asc(cafeGallery.sortOrder), asc(cafeGallery.createdAt));
  });

  app.post('/api/admin/gallery', async (request, reply) => {
    const me = request.auth!;
    const file = await request.file();
    if (!file) {
      reply.code(400).send({ error: 'No file provided', code: 'upload/missing' });
      return;
    }
    const buf = await file.toBuffer();
    let saved;
    try {
      saved = await saveValidatedImage(buf, file.mimetype, 'gallery', { maxLongestEdge: 1800, quality: 0.85 });
    } catch (err) {
      // Anything sharp cannot read (a PDF, an iPhone HEIC that was not
      // converted) lands here. Say so plainly rather than failing with a 500.
      request.log.warn({ err }, 'gallery upload failed');
      reply.code(400).send({
        error: 'That file is not a photo we can use. Try a JPEG, PNG or WebP.',
        code: 'upload/invalid',
      });
      return;
    }
    // New uploads sort to the end (highest sortOrder + 1)
    const existing = await db.select({ s: cafeGallery.sortOrder }).from(cafeGallery).orderBy(asc(cafeGallery.sortOrder));
    const nextOrder = existing.length > 0 ? Math.max(...existing.map((r) => r.s)) + 1 : 0;
    const [row] = await db
      .insert(cafeGallery)
      .values({ filePath: saved.url, sortOrder: nextOrder })
      .returning();
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.gallery_uploaded', entityType: 'cafe_gallery', entityId: row.id });
    return { id: row.id, url: row.filePath, caption: row.caption, sortOrder: row.sortOrder };
  });

  app.patch('/api/admin/gallery/:id', async (request, reply) => {
    const me = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { caption?: string | null };
    const [updated] = await db
      .update(cafeGallery)
      .set({ caption: body.caption ?? null })
      .where(eq(cafeGallery.id, id))
      .returning();
    if (!updated) {
      reply.code(404).send({ error: 'Image not found', code: 'gallery/not_found' });
      return;
    }
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.gallery_updated', entityType: 'cafe_gallery', entityId: id });
    return updated;
  });

  app.delete('/api/admin/gallery/:id', async (request, reply) => {
    const me = request.auth!;
    const { id } = request.params as { id: string };
    const [row] = await db.select().from(cafeGallery).where(eq(cafeGallery.id, id)).limit(1);
    if (!row) {
      reply.code(404).send({ error: 'Image not found', code: 'gallery/not_found' });
      return;
    }
    await db.delete(cafeGallery).where(eq(cafeGallery.id, id));
    // Best-effort file cleanup. URL is stored as "/uploads/<rel>" so strip prefix.
    await deleteImage(row.filePath.replace(/^\/uploads\//, ''));
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.gallery_deleted', entityType: 'cafe_gallery', entityId: id });
    return { ok: true };
  });

  app.post('/api/admin/gallery/reorder', async (request, reply) => {
    const me = request.auth!;
    const body = request.body as { ids?: string[] };
    if (!Array.isArray(body.ids)) {
      reply.code(400).send({ error: 'ids must be an array', code: 'validation/failed' });
      return;
    }
    for (let i = 0; i < body.ids.length; i++) {
      await db.update(cafeGallery).set({ sortOrder: i }).where(eq(cafeGallery.id, body.ids[i]));
    }
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'cafe.gallery_reordered', entityType: 'cafe_gallery' });
    return { ok: true };
  });
}

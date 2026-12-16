import type { App } from '../../lib/router.js';
import { db, inList } from '../../db/index.js';
import { cafes, eventTemplates, events, linuxInstalls, preRegistrations, repairImages, repairJobs, repairerEvents, skillCategories, users, venues } from '../../db/schema.js';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { eventTemplateSchema, oneOffEventSchema, readAutomationSettings } from '@circularity/shared';
import { addMonthsIso, generateInstances, todayIso } from '../../services/recurrence.js';
import { generateEventQrPng, qrUrlFor } from '../../services/qrcode.js';
import { checkInToken } from '../../utils/tokens.js';
import { audit } from '../../utils/audit.js';
import { env } from '../../env.js';
import { deleteImage } from '../../services/imageUpload.js';
import { CakemailError } from '../../services/cakemail.js';
import { pushNewsletter, type NewsletterPushSummary } from '../../services/newsletter.js';
import {
  InviteError,
  listEventInvitations,
  refreshEventInvitations,
  sendVolunteerInvites,
  type InviteResult,
} from '../../services/invites.js';

async function regenerateQr(eventId: string): Promise<string | null> {
  const [cafe] = await db.select({ publicUrl: cafes.publicUrl }).from(cafes).limit(1);
  if (!cafe || !cafe.publicUrl) return null;
  const [evt] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
  if (!evt) return null;
  const token = evt.checkInToken ?? checkInToken();
  const qrUrl = await generateEventQrPng(cafe.publicUrl, token, eventId);
  await db.update(events).set({ qrCodeUrl: qrUrl, checkInToken: token, updatedAt: new Date() }).where(eq(events.id, eventId));
  return qrUrl;
}

/**
 * Add this session's newsletter opt-ins to Yapla. Ending the session must
 * still succeed if Cakemail is down, so this reports the problem rather than
 * throwing.
 */
async function pushEventNewsletter(eventId: string): Promise<NewsletterPushSummary> {
  try {
    return await pushNewsletter(eventId);
  } catch (err) {
    const message = err instanceof CakemailError ? err.message : 'Could not reach Cakemail';
    return { configured: true, listId: null, pushed: 0, imported: 0, errors: [{ email: '', message }] };
  }
}

/**
 * Invite volunteers after creating a session. Creating the session must still
 * succeed if the email cannot be sent, so this returns the problem instead of
 * throwing.
 */
async function inviteVolunteersQuietly(eventId: string): Promise<InviteResult> {
  try {
    return await sendVolunteerInvites(eventId);
  } catch (err) {
    const message = err instanceof InviteError || err instanceof CakemailError ? err.message : 'Could not send the invitations';
    return { skipped: false, reason: null, recipients: 0, sent: 0, failed: 0, signupUrl: null, errors: [{ email: '', message }] };
  }
}

export async function adminEventsRoutes(app: App): Promise<void> {
  // List events
  app.get('/api/admin/events', async (request) => {
    const q = request.query as { status?: string; from?: string; to?: string };
    const conditions = [];
    if (q.status) conditions.push(eq(events.status, q.status as any));
    if (q.from) conditions.push(sql`${events.date} >= ${q.from}`);
    if (q.to) conditions.push(sql`${events.date} <= ${q.to}`);
    const whereExpr = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await db
      .select({
        id: events.id,
        name: events.name,
        date: events.date,
        startTime: events.startTime,
        endTime: events.endTime,
        status: events.status,
        isPublished: events.isPublished,
        supportsLinux: events.supportsLinux,
        templateId: events.templateId,
        venueId: events.venueId,
        venueName: venues.name,
      })
      .from(events)
      .innerJoin(venues, eq(venues.id, events.venueId))
      .where(whereExpr as any)
      .orderBy(desc(events.date));

    // Job counts per event
    const jobCounts = await db
      .select({ eventId: repairJobs.eventId, c: sql<number>`COUNT(*)` })
      .from(repairJobs)
      .groupBy(repairJobs.eventId);
    const map = new Map(jobCounts.map((r) => [r.eventId, Number(r.c)]));
    return rows.map((r) => ({ ...r, jobCount: map.get(r.id) ?? 0 }));
  });

  // Event detail
  app.get('/api/admin/events/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const rows = await db
      .select({ event: events, venue: venues })
      .from(events)
      .innerJoin(venues, eq(venues.id, events.venueId))
      .where(eq(events.id, id))
      .limit(1);
    if (rows.length === 0) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    const attending = await db
      .select({
        userId: users.id,
        displayName: users.displayName,
        confirmed: repairerEvents.confirmed,
      })
      .from(repairerEvents)
      .innerJoin(users, eq(users.id, repairerEvents.userId))
      .where(eq(repairerEvents.eventId, id));
    const jobs = await db
      .select()
      .from(repairJobs)
      .where(eq(repairJobs.eventId, id))
      .orderBy(desc(repairJobs.createdAt));
    const invitations = await listEventInvitations(id);
    return { ...rows[0], attending, jobs, invitations };
  });

  // Create one-off event
  app.post('/api/admin/events', async (request, reply) => {
    const me = request.auth!;
    const parsed = oneOffEventSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    const token = checkInToken();
    const [created] = await db
      .insert(events)
      .values({
        name: data.name,
        venueId: data.venueId,
        description: data.description ?? null,
        date: data.date,
        startTime: data.startTime,
        endTime: data.endTime,
        isPublished: data.isPublished ?? false,
        maxItems: data.maxItems ?? null,
        supportsLinux: data.supportsLinux ?? false,
        checkInToken: token,
        createdBy: me.sub,
      })
      .returning();
    const qrUrl = await regenerateQr(created.id);
    // If the cafe has turned on automatic invitations, this opens the volunteer
    // board and emails the team. A mail problem is reported, not fatal.
    const invite = await inviteVolunteersQuietly(created.id);
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'event.created',
      entityType: 'event',
      entityId: created.id,
      metadata: {
        invite: {
          skipped: invite.skipped,
          recipients: invite.recipients,
          sent: invite.sent,
          failed: invite.failed,
        },
      },
    });
    return { ...created, qrCodeUrl: qrUrl, invite };
  });

  // Update one-off / individual event
  app.patch('/api/admin/events/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const body = request.body as any;
    const [existing] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    const update: any = { updatedAt: new Date() };
    for (const k of ['name', 'venueId', 'description', 'date', 'startTime', 'endTime', 'isPublished', 'notes', 'maxItems', 'status', 'supportsLinux']) {
      if (body[k] !== undefined) update[k === 'venueId' ? 'venueId' : k] = body[k];
    }
    if (existing.templateId) update.isTemplateOverride = true;
    const [updated] = await db.update(events).set(update).where(eq(events.id, id)).returning();
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'event.updated', entityType: 'event', entityId: id });
    return updated;
  });

  // Delete a session outright.
  //
  // Only for one put in by mistake, like a duplicate or the wrong date. A
  // session that actually happened should be cancelled or completed instead,
  // so the record of it stays.
  //
  // The database already refuses to remove a session that has repairs against
  // it: repair_jobs.event_id is NO ACTION, so PostgreSQL raises a foreign key
  // error. That is the right answer, but it reaches the browser as an
  // unexplained failure, so we check first and say why in words. Photographs
  // and the list of who was coming are removed with it, because those cascade,
  // which is worth warning about before rather than explaining after.
  app.delete('/api/admin/events/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;

    const [existing] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }

    const [{ count }] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(repairJobs)
      .where(eq(repairJobs.eventId, id));

    if (count > 0) {
      reply.code(409).send({
        error:
          `This session has ${count} repair${count === 1 ? '' : 's'} recorded against it, ` +
          'so it cannot be deleted. Cancel it instead, which keeps the record of what happened.',
        code: 'event/has_repairs',
      });
      return;
    }

    // Linux installs point at the session the same way, so the database would
    // refuse in the same manner. Say so in words rather than letting a foreign
    // key error reach the browser.
    const [{ count: linuxCount }] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(linuxInstalls)
      .where(eq(linuxInstalls.eventId, id));

    if (linuxCount > 0) {
      reply.code(409).send({
        error:
          `This session has ${linuxCount} Linux install${linuxCount === 1 ? '' : 's'} recorded ` +
          'against it, so it cannot be deleted. Cancel it instead, which keeps the record of ' +
          'what happened.',
        code: 'event/has_linux_installs',
      });
      return;
    }

    // Visitors who pre-registered an item would lose it without a word.
    // Cancelling the session tells them, on their tracking page.
    const [{ count: preCount }] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(preRegistrations)
      .where(and(eq(preRegistrations.eventId, id), eq(preRegistrations.status, 'open')));

    if (preCount > 0) {
      reply.code(409).send({
        error:
          `${preCount} item${preCount === 1 ? ' is' : 's are'} pre-registered for this session, ` +
          'so it cannot be deleted. Cancel it instead, so the visitors can see it has been called off.',
        code: 'event/has_pre_registrations',
      });
      return;
    }

    await db.delete(events).where(eq(events.id, id));
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'event.deleted',
      entityType: 'event',
      entityId: id,
      metadata: { name: existing.name, date: existing.date },
    });
    return { ok: true };
  });

  // Wipe the repairs (the items) of one session, for testing the setup from
  // scratch. The event, its photos, pre-registrations, Linux records, rota,
  // volunteer attendance and QR code all stay.
  app.post('/api/admin/events/:id/clear', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [existing] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    const jobs = await db.select({ id: repairJobs.id }).from(repairJobs).where(eq(repairJobs.eventId, id));
    const jobIds = jobs.map((j) => j.id);
    const repairPics = jobIds.length
      ? await db.select({ filePath: repairImages.filePath }).from(repairImages).where(inList(repairImages.repairJobId, jobIds))
      : [];

    // One transaction: either all of the session's repairs go, or none do.
    // A pre-registration that became a repair goes back to "open", so the
    // visitor can check the item in again instead of being left pointing at a
    // repair that no longer exists.
    await db.batch([
      db.delete(repairImages).where(inList(repairImages.repairJobId, jobIds)),
      db
        .update(preRegistrations)
        .set({ status: 'open', repairJobId: null, checkedInAt: null, updatedAt: new Date() })
        .where(and(eq(preRegistrations.eventId, id), eq(preRegistrations.status, 'checked_in'))),
      db.delete(repairJobs).where(eq(repairJobs.eventId, id)),
    ]);
    // The rows are gone; tidy the files too. A failed delete here leaves an
    // orphan picture, never a broken page.
    await Promise.allSettled(repairPics.map((p) => deleteImage(p.filePath)));
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'event.data_cleared',
      entityType: 'event',
      entityId: id,
      metadata: {
        name: existing.name,
        date: existing.date,
        repairs: jobIds.length,
        photos: repairPics.length,
      },
    });
    return {
      ok: true,
      repairs: jobIds.length,
      photos: repairPics.length,
    };
  });

  app.post('/api/admin/events/:id/activate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [updated] = await db
      .update(events)
      .set({ status: 'active', updatedAt: new Date() })
      .where(eq(events.id, id))
      .returning();
    if (!updated) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'event.activated', entityType: 'event', entityId: id });
    return updated;
  });

  app.post('/api/admin/events/:id/complete', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [updated] = await db
      .update(events)
      .set({ status: 'completed', updatedAt: new Date() })
      .where(eq(events.id, id))
      .returning();
    if (!updated) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    // The end of a session is the natural moment to send the people who said
    // yes to the newsletter. This is best effort: a Cakemail problem must
    // never stop a volunteer from closing the session.
    const [cafe] = await db.select({ automations: cafes.automations }).from(cafes).limit(1);
    const settings = readAutomationSettings(cafe?.automations);
    const newsletter = settings.newsletterOnEnd
      ? await pushEventNewsletter(id)
      : { configured: true, listId: null, pushed: 0, imported: 0, errors: [] };
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'event.completed',
      entityType: 'event',
      entityId: id,
      metadata: {
        newsletter: {
          configured: newsletter.configured,
          listId: newsletter.listId,
          pushed: newsletter.pushed,
          imported: newsletter.imported,
          errors: newsletter.errors.length,
        },
      },
    });
    return { ...updated, newsletter };
  });

  /**
   * Send the volunteer invitation again, or for the first time. The event page
   * uses this, so recurring sessions can be invited too.
   */
  app.post('/api/admin/events/:id/invites', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const body = (request.body ?? {}) as { userIds?: unknown };
    let userIds: string[] | undefined;
    if (body.userIds !== undefined) {
      if (!Array.isArray(body.userIds)) {
        reply.code(400).send({ error: 'Choose the volunteers to invite', code: 'validation/failed' });
        return;
      }
      const ids = [...new Set(body.userIds.filter((value): value is string => typeof value === 'string'))];
      if (ids.length === 0) {
        reply.code(400).send({ error: 'Choose at least one volunteer', code: 'validation/failed' });
        return;
      }
      if (ids.length > 100 || ids.some((value) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))) {
        reply.code(400).send({ error: 'One of the selected volunteers is not valid', code: 'validation/failed' });
        return;
      }
      userIds = ids;
    }
    try {
      const result = await sendVolunteerInvites(id, { force: true, userIds });
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'event.invites_sent',
        entityType: 'event',
        entityId: id,
        metadata: { selected: userIds?.length ?? null, recipients: result.recipients, sent: result.sent, failed: result.failed },
      });
      return result;
    } catch (err) {
      if (err instanceof InviteError) {
        reply.code(err.code === 'event/not_found' || err.code === 'cafe/missing' ? 404 : 400).send({ error: err.message, code: err.code });
        return;
      }
      const message = err instanceof CakemailError ? err.message : 'Could not send the invitations';
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'event.invites_failed',
        entityType: 'event',
        entityId: id,
        metadata: { message },
      });
      reply.code(502).send({ error: message, code: 'event/invites_failed' });
    }
  });

  /** Refresh pending invitation delivery statuses from Cakemail. */
  app.post('/api/admin/events/:id/invites/refresh', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await refreshEventInvitations(id);
    } catch (err) {
      if (err instanceof InviteError) {
        reply.code(err.code === 'event/not_found' ? 404 : 400).send({ error: err.message, code: err.code });
        return;
      }
      const message = err instanceof CakemailError ? err.message : 'Could not check the invitation statuses';
      reply.code(502).send({ error: message, code: 'event/invites_refresh_failed' });
    }
  });

  app.post('/api/admin/events/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [updated] = await db
      .update(events)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(events.id, id))
      .returning();
    if (!updated) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    await audit({ request, actorId: me.sub, actorType: me.role, action: 'event.cancelled', entityType: 'event', entityId: id });
    return updated;
  });

  app.post('/api/admin/events/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { date?: string };
    if (!body?.date || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
      reply.code(400).send({ error: 'Date required', code: 'validation/failed' });
      return;
    }
    const me = request.auth!;
    const [orig] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!orig) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }
    const token = checkInToken();
    const [clone] = await db
      .insert(events)
      .values({
        name: orig.name,
        venueId: orig.venueId,
        description: orig.description,
        date: body.date,
        startTime: orig.startTime,
        endTime: orig.endTime,
        isPublished: orig.isPublished,
        maxItems: orig.maxItems,
        supportsLinux: orig.supportsLinux,
        checkInToken: token,
        templateId: null,
        createdBy: me.sub,
      })
      .returning();
    const qrUrl = await regenerateQr(clone.id);
    return { ...clone, qrCodeUrl: qrUrl };
  });

  app.post('/api/admin/events/:id/regenerate-qr', async (request, reply) => {
    const { id } = request.params as { id: string };
    const url = await regenerateQr(id);
    if (!url) {
      reply.code(400).send({ error: 'Could not generate QR', code: 'qr/failed' });
      return;
    }
    return { url };
  });

  // Repairer attendance
  app.put('/api/admin/events/:id/attendance', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { repairers: Array<{ userId: string; confirmed?: boolean }> };
    if (!Array.isArray(body?.repairers)) {
      reply.code(400).send({ error: 'Invalid payload', code: 'validation/failed' });
      return;
    }
    // One batch, so the list is replaced as a whole or not at all.
    await db.batch([
      db.delete(repairerEvents).where(eq(repairerEvents.eventId, id)),
      ...body.repairers.map((r) =>
        db.insert(repairerEvents).values({ eventId: id, userId: r.userId, confirmed: r.confirmed ?? false }).onConflictDoNothing(),
      ),
    ]);
    return { ok: true };
  });

  // Templates
  app.get('/api/admin/event-templates', async () => {
    // Joined to venues so the list can say where a repeating event happens,
    // the same as the events list does. Without it the admin page could only
    // show a name and a rule.
    const rows = await db
      .select({
        id: eventTemplates.id,
        name: eventTemplates.name,
        venueId: eventTemplates.venueId,
        venueName: venues.name,
        description: eventTemplates.description,
        startTime: eventTemplates.startTime,
        endTime: eventTemplates.endTime,
        recurrenceRule: eventTemplates.recurrenceRule,
        recurrenceEndDate: eventTemplates.recurrenceEndDate,
        maxItemsPerSession: eventTemplates.maxItemsPerSession,
        isPublished: eventTemplates.isPublished,
        supportsLinux: eventTemplates.supportsLinux,
      })
      .from(eventTemplates)
      .leftJoin(venues, eq(eventTemplates.venueId, venues.id))
      .orderBy(asc(eventTemplates.name));
    return rows;
  });

  app.post('/api/admin/event-templates', async (request, reply) => {
    const me = request.auth!;
    const parsed = eventTemplateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    const [created] = await db
      .insert(eventTemplates)
      .values({
        name: data.name,
        venueId: data.venueId,
        description: data.description ?? null,
        startTime: data.startTime,
        endTime: data.endTime,
        recurrenceRule: data.recurrenceRule as any,
        recurrenceEndDate: data.recurrenceEndDate ?? null,
        maxItemsPerSession: data.maxItemsPerSession ?? null,
        isPublished: data.isPublished ?? false,
        supportsLinux: data.supportsLinux ?? false,
        createdBy: me.sub,
      })
      .returning();

    // Generate instances
    await generateInstancesForTemplate(created.id, me.sub);

    await audit({ request, actorId: me.sub, actorType: me.role, action: 'template.created', entityType: 'event_template', entityId: created.id });
    return created;
  });

  app.patch('/api/admin/event-templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const body = request.body as { regenerate?: 'all_future' | 'none'; data: any };
    const parsed = eventTemplateSchema.partial().safeParse(body?.data);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    const update: any = { updatedAt: new Date() };
    if (data.name !== undefined) update.name = data.name;
    if (data.venueId !== undefined) update.venueId = data.venueId;
    if (data.description !== undefined) update.description = data.description;
    if (data.startTime !== undefined) update.startTime = data.startTime;
    if (data.endTime !== undefined) update.endTime = data.endTime;
    if (data.recurrenceRule !== undefined) update.recurrenceRule = data.recurrenceRule;
    if (data.recurrenceEndDate !== undefined) update.recurrenceEndDate = data.recurrenceEndDate;
    if (data.maxItemsPerSession !== undefined) update.maxItemsPerSession = data.maxItemsPerSession;
    if (data.isPublished !== undefined) update.isPublished = data.isPublished;
    if (data.supportsLinux !== undefined) update.supportsLinux = data.supportsLinux;
    const [updated] = await db.update(eventTemplates).set(update).where(eq(eventTemplates.id, id)).returning();

    if (body.regenerate === 'all_future') {
      const rebuilt = await regenerateFutureInstances(id, me.sub);
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'template.regenerated',
        entityType: 'event_template',
        entityId: id,
        metadata: rebuilt,
      });
      return { ...updated, regenerated: rebuilt };
    }
    return updated;
  });

  app.delete('/api/admin/event-templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await db.delete(eventTemplates).where(eq(eventTemplates.id, id));
    return { ok: true };
  });

  // Public QR png passthrough (admin only)
  app.get('/api/admin/events/:id/qr.png', async (request, reply) => {
    const { id } = request.params as { id: string };
    const [evt] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!evt || !evt.qrCodeUrl) {
      reply.code(404).send({ error: 'QR not found', code: 'qr/not_found' });
      return;
    }
    return reply.redirect(evt.qrCodeUrl);
  });
}

/**
 * Rebuild the sessions a repeating event has put on the calendar, from today on.
 *
 * A session that already has something recorded against it is never deleted.
 * Somebody checked an item in there, or a computer was written up, and that is
 * the record of a real day. Deleting it used to fail outright: the database
 * refuses to remove a session that repairs point at, so the whole request
 * ended in an unexplained error and nothing was rebuilt at all. A session
 * running today is the usual victim, because "future" includes today.
 *
 * So those sessions are updated in place instead. They keep their date, their
 * check-in link and their QR poster, which are all in use, and they pick up the
 * changes to the template, which is what the organiser asked for.
 *
 * Everything else is a placeholder nobody has used yet, so it is removed and
 * built again from the current rule. Sessions edited by hand are left alone
 * either way, as they always were.
 */
async function regenerateFutureInstances(
  templateId: string,
  actorId: string,
): Promise<{ kept: number; removed: number }> {
  const [tpl] = await db.select().from(eventTemplates).where(eq(eventTemplates.id, templateId)).limit(1);
  if (!tpl) return { kept: 0, removed: 0 };

  const future = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.templateId, templateId),
        sql`${events.date} >= ${todayIso()}`,
        eq(events.isTemplateOverride, false),
      ),
    );
  const futureIds = future.map((e) => e.id);

  const inUse = new Set<string>();
  if (futureIds.length > 0) {
    const [withRepairs, withLinux] = await Promise.all([
      db
        .selectDistinct({ id: repairJobs.eventId })
        .from(repairJobs)
        .where(inList(repairJobs.eventId, futureIds)),
      db
        .selectDistinct({ id: linuxInstalls.eventId })
        .from(linuxInstalls)
        .where(inList(linuxInstalls.eventId, futureIds)),
    ]);
    for (const row of [...withRepairs, ...withLinux]) inUse.add(row.id);
  }

  const removable = futureIds.filter((eventId) => !inUse.has(eventId));
  if (removable.length > 0) {
    await db.delete(events).where(inList(events.id, removable));
  }

  // The edit still has to reach the sessions we kept, otherwise an organiser
  // who moves the start time, or ticks Linux help, would find today's session
  // quietly left on the old details.
  if (inUse.size > 0) {
    await db
      .update(events)
      .set({
        name: tpl.name,
        venueId: tpl.venueId,
        description: tpl.description,
        startTime: tpl.startTime,
        endTime: tpl.endTime,
        isPublished: tpl.isPublished,
        maxItems: tpl.maxItemsPerSession,
        supportsLinux: tpl.supportsLinux,
        updatedAt: new Date(),
      })
      .where(inList(events.id, [...inUse]));
  }

  await generateInstancesForTemplate(templateId, actorId);
  return { kept: inUse.size, removed: removable.length };
}

async function generateInstancesForTemplate(templateId: string, createdBy: string): Promise<void> {
  const [tpl] = await db.select().from(eventTemplates).where(eq(eventTemplates.id, templateId)).limit(1);
  if (!tpl) return;
  const [cafe] = await db.select({ publicUrl: cafes.publicUrl }).from(cafes).limit(1);
  const from = todayIso();
  const to = tpl.recurrenceEndDate ?? addMonthsIso(from, env.EVENT_GENERATION_MONTHS);
  const dates = generateInstances(tpl.recurrenceRule as any, from, to);

  // Skip dates that already have a session from this template. One query for
  // all of them, rather than one per date as in the old Docker edition: D1 is a
  // network hop away, so round trips add up.
  const existing = new Set(
    (
      await db
        .select({ date: events.date })
        .from(events)
        .where(and(eq(events.templateId, templateId), inList(events.date, dates)))
    ).map((r) => r.date),
  );
  const inserts = dates
    .filter((date) => !existing.has(date))
    .map((date) => {
      const id = crypto.randomUUID();
      return db.insert(events).values({
        id,
        templateId,
        name: tpl.name,
        venueId: tpl.venueId,
        description: tpl.description,
        date,
        startTime: tpl.startTime,
        endTime: tpl.endTime,
        isPublished: tpl.isPublished,
        maxItems: tpl.maxItemsPerSession,
        supportsLinux: tpl.supportsLinux,
        checkInToken: checkInToken(),
        // Drawn the first time somebody opens it. See services/qrcode.ts.
        qrCodeUrl: cafe?.publicUrl ? qrUrlFor(id) : null,
        createdBy,
      });
    });
  for (let i = 0; i < inserts.length; i += 50) {
    const group = inserts.slice(i, i + 50);
    if (group.length > 0) await db.batch(group as [typeof group[number], ...typeof group]);
  }
}

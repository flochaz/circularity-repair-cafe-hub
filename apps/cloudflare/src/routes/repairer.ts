import type { App, HubReply, HubRequest } from '../lib/router.js';
import { db, isUniqueViolation } from '../db/index.js';
import { cafes, events, preRegistrations, repairImages, repairJobs, skillCategories, users, venues } from '../db/schema.js';
import { and, asc, count, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  MAX_CO2_SAVING_KG,
  assistedCheckInSchema,
  jobDonationSchema,
  jobEditSchema,
  jobFeedbackSchema,
  needsPatTest,
  patRecordSchema,
  repairDifficultySchema,
  type PatResult,
} from '@circularity/shared';
import { cafeFeatures, retentionDate } from '../services/preRegistration.js';
import { saveValidatedImage } from '../services/imageUpload.js';
import { withJobNumber } from '../services/jobNumber.js';
import { cardInUse, cardInUseError } from '../services/cardNumbers.js';
import { randomToken } from '../utils/tokens.js';
import { audit } from '../utils/audit.js';
import { repairerSummary } from '../utils/users.js';
import { withoutVisitorToken } from '../utils/visitor.js';
import { env } from '../env.js';
import { resolveSaving } from '../services/co2.js';

export async function repairerRoutes(app: App): Promise<void> {
  app.addHook('preHandler', app.requireRole('super_admin', 'admin', 'repairer'));

  app.get('/api/repairer/me', async (request) => {
    const me = request.auth!;
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, me.sub))
      .limit(1);
    if (!user) return null;
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      bio: user.bio,
      avatarUrl: user.avatarUrl,
      role: user.role,
      skills: user.skills,
      joinDate: user.joinDate,
      repairCountCache: user.repairCountCache,
      showOnPublicPage: user.showOnPublicPage,
      showOnHomePage: user.showOnHomePage,
    };
  });

  // Update your own profile. Repairers can edit their display name, bio and
  // public-visibility toggle. Skills, role and email remain admin-only.
  app.patch('/api/repairer/me', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as {
      displayName?: string;
      bio?: string | null;
      showOnPublicPage?: boolean;
      showOnHomePage?: boolean;
    };
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (typeof body.displayName === 'string') {
      const trimmed = body.displayName.trim();
      if (trimmed.length < 1 || trimmed.length > 100) {
        reply.code(400).send({ error: 'Display name must be 1–100 characters', code: 'validation/failed' });
        return;
      }
      update.displayName = trimmed;
    }
    if ('bio' in body) {
      if (body.bio === null || body.bio === '') {
        update.bio = null;
      } else if (typeof body.bio === 'string') {
        if (body.bio.length > 2000) {
          reply.code(400).send({ error: 'Bio is too long (max 2000 chars)', code: 'validation/failed' });
          return;
        }
        update.bio = body.bio;
      }
    }
    if (typeof body.showOnPublicPage === 'boolean') {
      update.showOnPublicPage = body.showOnPublicPage;
    }
    if (typeof body.showOnHomePage === 'boolean') {
      update.showOnHomePage = body.showOnHomePage;
    }
    const [updated] = await db.update(users).set(update).where(eq(users.id, me.sub)).returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'user.self_updated',
      entityType: 'user',
      entityId: me.sub,
    });
    return {
      id: updated.id,
      displayName: updated.displayName,
      bio: updated.bio,
      avatarUrl: updated.avatarUrl,
      showOnPublicPage: updated.showOnPublicPage,
      showOnHomePage: updated.showOnHomePage,
    };
  });

  // Upload your own avatar. Mirrors the admin avatar endpoint but scoped to self.
  app.post('/api/repairer/me/avatar', async (request, reply) => {
    const me = request.auth!;
    const file = await request.file();
    if (!file) {
      reply.code(400).send({ error: 'No file provided', code: 'upload/missing' });
      return;
    }
    const buf = await file.toBuffer();
    try {
      const saved = await saveValidatedImage(buf, file.mimetype, 'profiles', {
        maxLongestEdge: 600,
        quality: 0.85,
      });
      await db.update(users).set({ avatarUrl: saved.url, updatedAt: new Date() }).where(eq(users.id, me.sub));
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'user.avatar_self_updated',
        entityType: 'user',
        entityId: me.sub,
      });
      return { url: saved.url };
    } catch (err) {
      request.log.warn({ err }, 'avatar upload failed');
      reply.code(400).send({ error: 'Could not process image', code: 'upload/invalid' });
    }
  });

  app.delete('/api/repairer/me/avatar', async (request) => {
    const me = request.auth!;
    await db.update(users).set({ avatarUrl: null, updatedAt: new Date() }).where(eq(users.id, me.sub));
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'user.avatar_self_removed',
      entityType: 'user',
      entityId: me.sub,
    });
    return { ok: true };
  });

  app.get('/api/repairer/active-event', async (request) => {
    const me = request.auth!;
    const rows = await db
      .select({ event: events, venue: venues })
      .from(events)
      .innerJoin(venues, eq(venues.id, events.venueId))
      .where(eq(events.status, 'active'))
      .orderBy(asc(events.date))
      .limit(1);
    if (rows.length === 0) {
      return { event: null, jobs: [], counts: null, myJobs: [], donationsTotal: 0, returningCount: 0 };
    }
    const evt = rows[0].event;
    const repairer2 = alias(users, 'repairer2');
    const jobRows = await db
      .select({
        id: repairJobs.id,
        jobNumber: repairJobs.jobNumber,
        previousJobId: repairJobs.previousJobId,
        cardNumber: repairJobs.cardNumber,
        cardReturnedAt: repairJobs.cardReturnedAt,
        donationAmount: repairJobs.donationAmount,
        customerName: repairJobs.customerName,
        itemDescription: repairJobs.itemDescription,
        faultDescription: repairJobs.faultDescription,
        itemBrand: repairJobs.itemBrand,
        status: repairJobs.status,
        repairerId: repairJobs.repairerId,
        repairerName: users.displayName,
        repairer2Id: repairJobs.repairer2Id,
        repairer2Name: repairer2.displayName,
        createdAt: repairJobs.createdAt,
        acceptedAt: repairJobs.acceptedAt,
        completedAt: repairJobs.completedAt,
        categoryId: repairJobs.itemCategoryId,
        category: skillCategories.name,
        categoryIcon: skillCategories.icon,
        categoryColour: skillCategories.colour,
        itemIsElectrical: repairJobs.isElectrical,
        categoryIsElectrical: skillCategories.isElectrical,
        patResult: repairJobs.patResult,
      })
      .from(repairJobs)
      .leftJoin(skillCategories, eq(skillCategories.id, repairJobs.itemCategoryId))
      .leftJoin(users, eq(users.id, repairJobs.repairerId))
      .leftJoin(repairer2, eq(repairer2.id, repairJobs.repairer2Id))
      .where(eq(repairJobs.eventId, evt.id))
      .orderBy(desc(repairJobs.createdAt));

    // Electrical items are picked out in the queue while the cafe does PAT
    // tests. With PAT testing off, nothing is picked out.
    const { patTestingEnabled } = await cafeFeatures();
    const jobs = jobRows.map(({ itemIsElectrical, categoryIsElectrical, patResult, ...job }) => ({
      ...job,
      needsPat: needsPatTest(patTestingEnabled, itemIsElectrical, categoryIsElectrical),
      patResult: patTestingEnabled ? patResult : null,
    }));

    const counts = {
      waiting: jobs.filter((j) => j.status === 'waiting').length,
      in_progress: jobs.filter((j) => j.status === 'in_progress').length,
      completed: jobs.filter((j) => j.status === 'completed').length,
      cannot_repair: jobs.filter((j) => j.status === 'cannot_repair').length,
      awaiting_return: jobs.filter((j) => j.status === 'awaiting_return').length,
      abandoned: jobs.filter((j) => j.status === 'abandoned').length,
    };
    const donationsTotal =
      Math.round(jobs.reduce((sum, j) => sum + (j.donationAmount == null ? 0 : Number(j.donationAmount)), 0) * 100) / 100;

    // Items paused for a part in an earlier session that nobody has brought
    // into this one yet. The queue shows a button when there are any.
    const [{ n: returningCount }] = await db
      .select({ n: count() })
      .from(repairJobs)
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .where(
        and(
          eq(repairJobs.status, 'awaiting_return'),
          ne(repairJobs.eventId, evt.id),
          inArray(events.status, ['active', 'completed']),
          sql`NOT EXISTS (SELECT 1 FROM repair_jobs child WHERE child.previous_job_id = ${repairJobs.id})`,
        ),
      );

    return {
      event: { ...evt, venueName: rows[0].venue.name },
      jobs,
      counts,
      donationsTotal,
      returningCount: Number(returningCount ?? 0),
      myJobs: jobs.filter((j) => (j.repairerId === me.sub || j.repairer2Id === me.sub) && j.status === 'in_progress'),
    };
  });

  // Items left with us for a part in an earlier session. The check-in page
  // lists them when the visitor comes back, so the item can join today's queue
  // without retyping it.
  app.get('/api/repairer/returning', async () => {
    const [active] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.status, 'active'))
      .orderBy(asc(events.date))
      .limit(1);
    if (!active) return { items: [] };

    const items = await db
      .select({
        id: repairJobs.id,
        jobNumber: repairJobs.jobNumber,
        customerName: repairJobs.customerName,
        itemDescription: repairJobs.itemDescription,
        itemBrand: repairJobs.itemBrand,
        outcomeNotes: repairJobs.outcomeNotes,
        createdAt: repairJobs.createdAt,
        eventId: events.id,
        eventName: events.name,
        eventDate: events.date,
        category: skillCategories.name,
      })
      .from(repairJobs)
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .leftJoin(skillCategories, eq(skillCategories.id, repairJobs.itemCategoryId))
      .where(
        and(
          eq(repairJobs.status, 'awaiting_return'),
          ne(repairJobs.eventId, active.id),
          inArray(events.status, ['active', 'completed']),
          sql`NOT EXISTS (SELECT 1 FROM repair_jobs child WHERE child.previous_job_id = ${repairJobs.id})`,
        ),
      )
      .orderBy(asc(events.date), asc(repairJobs.createdAt));

    return { items };
  });

  // Bring a paused item into the active session as a new job. The original
  // stays in its own session, and the new row points at it, so both are kept
  // and the statistics can report how the return ended.
  app.post('/api/repairer/returning/:id/import', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;

    const [active] = await db
      .select()
      .from(events)
      .where(eq(events.status, 'active'))
      .orderBy(asc(events.date))
      .limit(1);
    if (!active) {
      reply.code(400).send({ error: 'There is no active event to add the item to', code: 'event/not_active' });
      return;
    }

    const [original] = await db
      .select({ job: repairJobs, event: events })
      .from(repairJobs)
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .where(eq(repairJobs.id, id))
      .limit(1);
    if (!original) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    // Check the link first: importing closes the original as collected, so a
    // second tap on a stale page should still say "already imported" rather
    // than "not waiting for a part".
    const [already] = await db
      .select({ id: repairJobs.id, jobNumber: repairJobs.jobNumber })
      .from(repairJobs)
      .where(eq(repairJobs.previousJobId, original.job.id))
      .limit(1);
    if (already) {
      reply.code(409).send({
        error: 'That item is already in a later session',
        code: 'returning/already_imported',
        jobId: already.id,
        jobNumber: already.jobNumber,
      });
      return;
    }

    if (original.job.status !== 'awaiting_return') {
      reply.code(409).send({
        error: 'This item is not waiting for a part',
        code: 'returning/not_awaiting',
      });
      return;
    }
    if (original.job.eventId === active.id) {
      reply.code(409).send({
        error: 'This item is paused in the current session. Use "They are back: carry on" instead.',
        code: 'returning/current_event',
      });
      return;
    }

    const features = await cafeFeatures();
    // Keep the visitor's details only when they agreed to us storing them.
    const keepVisitor = original.job.gdprConsent;
    const customerToken = randomToken(16);

    let created;
    try {
      [created] = await withJobNumber((jobNumber) =>
        db
          .insert(repairJobs)
          .values({
            eventId: active.id,
            jobNumber,
            previousJobId: original.job.id,
            customerName: keepVisitor ? original.job.customerName : null,
            customerContact: keepVisitor ? original.job.customerContact : null,
            customerEmail: keepVisitor ? original.job.customerEmail : null,
            customerPostalCode: keepVisitor ? original.job.customerPostalCode : null,
            customerCity: keepVisitor ? original.job.customerCity : null,
            customerToken,
            itemDescription: original.job.itemDescription,
            itemCategoryId: original.job.itemCategoryId,
            itemBrand: original.job.itemBrand,
            purchaseYear: original.job.purchaseYear,
            referralSource: original.job.referralSource,
            weightKg: original.job.weightKg,
            faultDescription: original.job.faultDescription,
            createdById: me.sub,
            // They came back, so this attempt is not their first visit.
            isFirstVisit: features.askFirstVisitEnabled ? false : null,
            gdprConsent: keepVisitor,
            co2FactorId: original.job.co2FactorId,
            isElectrical: original.job.isElectrical,
            dataRetentionDate: retentionDate(features.dataRetentionDays),
          })
          .returning(),
      );
    } catch (err) {
      // Two volunteers can press the button at once; the unique link stops
      // the second one and we answer the same way as the check above.
      if (isUniqueViolation(err, 'repair_jobs.previous_job_id')) {
        reply.code(409).send({
          error: 'That item is already in a later session',
          code: 'returning/already_imported',
        });
        return;
      }
      throw err;
    }

    // The visitor took the item home to get the part, and has now brought it
    // back. Close the earlier attempt as collected so its tracking link no
    // longer says "waiting for your next visit"; the link to this new job
    // keeps the two together.
    // Leave completedAt empty: this attempt was paused, not repaired, and a
    // date here would count the weeks between visits as repair time.
    await db
      .update(repairJobs)
      .set({ status: 'returned', updatedAt: new Date() })
      .where(eq(repairJobs.id, original.job.id));

    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.standby_imported',
      entityType: 'repair_job',
      entityId: created.id,
      metadata: {
        previousJobId: original.job.id,
        previousJobNumber: original.job.jobNumber,
        eventId: active.id,
      },
    });

    return { id: created.id, jobNumber: created.jobNumber, eventId: active.id };
  });

  // Staff-assisted check-in. Lets a logged-in repairer register an item on
  // behalf of a walk-in who can't use the QR self-service flow (e.g. no phone).
  // The job is created against the *active* event — the same one the dashboard
  // shows — so it drops straight into the shared queue everyone is watching.
  app.post('/api/repairer/checkin', async (request, reply) => {
    const me = request.auth!;
    const parsed = assistedCheckInSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;

    const [activeEvent] = await db
      .select()
      .from(events)
      .where(eq(events.status, 'active'))
      .orderBy(asc(events.date))
      .limit(1);
    if (!activeEvent) {
      reply.code(400).send({ error: 'There is no active event to check in to', code: 'event/not_active' });
      return;
    }

    const customerName = data.customerName?.trim() || null;
    const customerContact = data.customerContact?.trim() || null;
    const customerEmail = data.customerEmail?.trim().toLowerCase() || null;
    const customerPostalCode = data.customerPostalCode?.trim() || null;
    const customerCity = data.customerCity?.trim() || null;
    // Only record consent when we are actually storing something personal.
    const hasPii =
      Boolean(customerName) ||
      Boolean(customerContact) ||
      Boolean(customerEmail) ||
      Boolean(customerPostalCode) ||
      Boolean(customerCity);
    const gdprConsent = hasPii ? data.gdprConsent === true : false;
    // Newsletter consent is separate from consent to store the repair.
    const newsletterOptIn = data.newsletterOptIn === true;
    const newsletterEmail = newsletterOptIn ? data.newsletterEmail?.trim().toLowerCase() || null : null;
    // Mint a tracking token like the public flow so the item still has a stable
    // tracker, even though a device-less customer will rely on the job number.
    const customerToken = randomToken(16);

    const [cafe] = await db.select({ dataRetentionDays: cafes.dataRetentionDays }).from(cafes).limit(1);
    const retentionDays = cafe?.dataRetentionDays ?? env.DATA_RETENTION_DEFAULT_DAYS;
    const retentionDate = new Date();
    retentionDate.setDate(retentionDate.getDate() + retentionDays);

    // A card number only has to be unique among the open jobs in this event.
    // While the cafe does not use cards, a number sent anyway is ignored.
    const cardNumber = (await cafeFeatures()).cardNumbersEnabled ? (data.cardNumber ?? null) : null;
    if (cardNumber != null && (await cardInUse(activeEvent.id, cardNumber))) {
      reply.code(409).send(cardInUseError(cardNumber));
      return;
    }

    const [job] = await withJobNumber((jobNumber) =>
      db
        .insert(repairJobs)
        .values({
          eventId: activeEvent.id,
          jobNumber,
          customerName,
          customerContact,
          customerEmail,
          customerPostalCode,
          customerCity,
          referralSource: data.referralSource ?? null,
          customerToken,
          itemDescription: data.itemDescription,
          itemCategoryId: data.itemCategoryId ?? null,
          // Recorded now so the CO2 saving can be worked out at the end. The
          // repairer can correct it if the visitor picked the wrong thing.
          co2FactorId: data.co2FactorId ?? null,
          itemBrand: data.itemBrand ?? null,
          purchaseYear: data.purchaseYear ?? null,
          createdById: me.sub,
          weightKg: data.weightKg != null ? String(data.weightKg) : null,
          isFirstVisit: data.isFirstVisit ?? null,
          cardNumber,
          faultDescription: data.faultDescription,
          gdprConsent,
          newsletterOptIn,
          newsletterEmail,
          newsletterOptInAt: newsletterOptIn ? new Date() : null,
          dataRetentionDate: retentionDate.toISOString().slice(0, 10),
        })
        .returning(),
    );
    const jobNumber = job.jobNumber;

    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'checkin.assisted',
      entityType: 'repair_job',
      entityId: job.id,
      metadata: { eventId: activeEvent.id, jobNumber },
    });

    return {
      id: job.id,
      jobNumber: job.jobNumber,
      status: job.status,
      customerToken,
    };
  });

  // Who a repair can be put in the name of. Any signed-in member of staff can
  // read the list: the person running the queue may not be an admin.
  app.get('/api/repairer/volunteers', async () => {
    return db
      .select({ id: users.id, displayName: users.displayName, role: users.role })
      .from(users)
      .where(eq(users.isActive, true))
      .orderBy(asc(users.displayName));
  });

  app.get('/api/repairer/jobs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const repairer2 = alias(users, 'repairer2');
    const rows = await db
      .select({
        job: repairJobs,
        category: skillCategories,
        event: events,
        venue: venues,
        repairer: repairerSummary,
        repairer2: { id: repairer2.id, displayName: repairer2.displayName, avatarUrl: repairer2.avatarUrl },
      })
      .from(repairJobs)
      .leftJoin(skillCategories, eq(skillCategories.id, repairJobs.itemCategoryId))
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .innerJoin(venues, eq(venues.id, events.venueId))
      .leftJoin(users, eq(users.id, repairJobs.repairerId))
      .leftJoin(repairer2, eq(repairer2.id, repairJobs.repairer2Id))
      .where(eq(repairJobs.id, id))
      .limit(1);
    if (rows.length === 0) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    const images = await db
      .select()
      .from(repairImages)
      .where(eq(repairImages.repairJobId, id))
      .orderBy(asc(repairImages.createdAt));
    const job = rows[0].job;
    const features = await cafeFeatures();

    // The PAT test, while the cafe does them. Null otherwise, so the page
    // shows nothing about it.
    let pat = null;
    if (features.patTestingEnabled) {
      const [tester] = job.patTestedBy
        ? await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, job.patTestedBy)).limit(1)
        : [];
      pat = {
        needed: needsPatTest(true, job.isElectrical, rows[0].category?.isElectrical),
        itemIsElectrical: job.isElectrical,
        categoryIsElectrical: rows[0].category?.isElectrical ?? false,
        result: job.patResult,
        testedAt: job.patTestedAt,
        testedBy: job.patTestedBy,
        testedByName: tester?.displayName ?? null,
        notes: job.patNotes,
      };
    }

    // What a repairer found out before the session, if it was pre-registered.
    const [pre] = await db
      .select({
        researchNotes: preRegistrations.researchNotes,
        createdAt: preRegistrations.createdAt,
        claimedAt: preRegistrations.claimedAt,
        repairerName: users.displayName,
      })
      .from(preRegistrations)
      .leftJoin(users, eq(users.id, preRegistrations.repairerId))
      .where(eq(preRegistrations.repairJobId, id))
      .limit(1);

    // The session this item came back from, and the session it went on to.
    // Both are summaries: the page shows the part needed and a link, not a
    // second copy of the visitor's details.
    const previousRows = job.previousJobId
      ? await db
          .select({
            id: repairJobs.id,
            jobNumber: repairJobs.jobNumber,
            status: repairJobs.status,
            outcomeNotes: repairJobs.outcomeNotes,
            itemDescription: repairJobs.itemDescription,
            createdAt: repairJobs.createdAt,
            eventName: events.name,
            eventDate: events.date,
          })
          .from(repairJobs)
          .innerJoin(events, eq(events.id, repairJobs.eventId))
          .where(eq(repairJobs.id, job.previousJobId))
          .limit(1)
      : [];
    const followUpRows = await db
      .select({
        id: repairJobs.id,
        jobNumber: repairJobs.jobNumber,
        status: repairJobs.status,
        createdAt: repairJobs.createdAt,
        eventName: events.name,
        eventDate: events.date,
      })
      .from(repairJobs)
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .where(eq(repairJobs.previousJobId, id))
      .limit(1);

    return {
      ...rows[0],
      job: withoutVisitorToken(job),
      images,
      pat,
      preRegistration: pre ?? null,
      previousJob: previousRows[0] ?? null,
      followUpJob: followUpRows[0] ?? null,
    };
  });

  // Correct the details of an existing repair, whatever its status. This is
  // the record as registered: item, fault, visitor and card. Status, repairer
  // and outcome are changed through their own actions.
  app.patch('/api/repairer/jobs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const parsed = jobEditSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    const cardNumber = data.cardNumber ?? null;
    // Only a card that is still out can clash with another visitor's card.
    // A card handed back at the exit is history, like the admin edit.
    if (cardNumber != null && existing.cardReturnedAt === null && (await cardInUse(existing.eventId, cardNumber, id))) {
      reply.code(409).send(cardInUseError(cardNumber));
      return;
    }
    const [updated] = await db
      .update(repairJobs)
      .set({
        itemDescription: data.itemDescription.trim(),
        faultDescription: data.faultDescription.trim(),
        itemBrand: data.itemBrand?.trim() || null,
        itemCategoryId: data.itemCategoryId ?? null,
        customerName: data.customerName?.trim() || null,
        customerContact: data.customerContact?.trim() || null,
        customerEmail: data.customerEmail?.trim().toLowerCase() || null,
        customerPostalCode: data.customerPostalCode?.trim() || null,
        customerCity: data.customerCity?.trim() || null,
        ...(data.referralSource !== undefined ? { referralSource: data.referralSource } : {}),
        ...(data.purchaseYear !== undefined ? { purchaseYear: data.purchaseYear } : {}),
        ...(data.repairDifficulty !== undefined ? { repairDifficulty: data.repairDifficulty } : {}),
        weightKg: data.weightKg != null ? String(data.weightKg) : null,
        isFirstVisit: data.isFirstVisit ?? null,
        cardNumber,
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.edited',
      entityType: 'repair_job',
      entityId: id,
      metadata: { status: existing.status, cardNumber },
    });
    return withoutVisitorToken(updated);
  });

  // The visitor hands the numbered card back at the exit. Only then is the
  // number free for another visitor, whatever the repair's status.
  app.patch('/api/repairer/jobs/:id/card-return', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const returned = (request.body as { returned?: unknown } | undefined)?.returned;
    if (typeof returned !== 'boolean') {
      reply.code(400).send({ error: 'returned must be true or false', code: 'validation/failed' });
      return;
    }
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    if (existing.cardNumber == null) {
      reply.code(400).send({ error: 'This repair has no card', code: 'card/none' });
      return;
    }
    if (returned && existing.cardReturnedAt) return withoutVisitorToken(existing);
    if (!returned && existing.cardReturnedAt === null) return withoutVisitorToken(existing);
    if (!returned && (await cardInUse(existing.eventId, existing.cardNumber, id))) {
      reply.code(409).send(cardInUseError(existing.cardNumber));
      return;
    }
    const [updated] = await db
      .update(repairJobs)
      .set({ cardReturnedAt: returned ? new Date() : null, updatedAt: new Date() })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: returned ? 'repair.card_returned' : 'repair.card_not_returned',
      entityType: 'repair_job',
      entityId: id,
      metadata: { cardNumber: existing.cardNumber },
    });
    return withoutVisitorToken(updated);
  });

  // Money the visitor puts in the box at the exit. Null clears it.
  app.patch('/api/repairer/jobs/:id/donation', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const parsed = jobDonationSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Enter a donation amount, or leave it empty', code: 'validation/failed' });
      return;
    }
    const [existing] = await db.select({ id: repairJobs.id }).from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    const amount = parsed.data.amount;
    const [updated] = await db
      .update(repairJobs)
      .set({
        donationAmount: amount === null ? null : amount.toFixed(2),
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.donation_recorded',
      entityType: 'repair_job',
      entityId: id,
      metadata: { amount },
    });
    return withoutVisitorToken(updated);
  });

  // ── PAT testing ────────────────────────────────────────────────────────
  // Record the result of a PAT test: who did it and when come from the
  // sign-in and the clock, never from the form. Only while the cafe does PAT
  // tests, and only by the repairer working on the item or an admin.
  async function patTarget(request: HubRequest, reply: HubReply) {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const { patTestingEnabled } = await cafeFeatures();
    if (!patTestingEnabled) {
      reply.code(404).send({ error: 'PAT testing is switched off', code: 'pat/off' });
      return null;
    }
    const [job] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!job) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return null;
    }
    if (job.repairerId !== me.sub && job.repairer2Id !== me.sub && me.role === 'repairer') {
      reply.code(403).send({ error: 'Not your job', code: 'job/not_owner' });
      return null;
    }
    return job;
  }

  app.patch('/api/repairer/jobs/:id/pat', async (request, reply) => {
    const me = request.auth!;
    const parsed = patRecordSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Choose Passed, Failed or Not needed', code: 'validation/failed' });
      return;
    }
    const job = await patTarget(request, reply);
    if (!job) return;
    const [updated] = await db
      .update(repairJobs)
      .set({
        patResult: parsed.data.result,
        patNotes: parsed.data.notes?.trim() || null,
        patTestedAt: new Date(),
        patTestedBy: me.sub,
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, job.id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.pat_recorded',
      entityType: 'repair_job',
      entityId: job.id,
      metadata: { result: parsed.data.result },
    });
    return withoutVisitorToken(updated);
  });

  // Say whether this one item is electrical, whatever its category says.
  // Null goes back to following the category.
  app.patch('/api/repairer/jobs/:id/electrical', async (request, reply) => {
    const me = request.auth!;
    const body = (request.body ?? {}) as { isElectrical?: unknown };
    if (!(body.isElectrical === true || body.isElectrical === false || body.isElectrical === null)) {
      reply.code(400).send({ error: 'isElectrical must be true, false or null', code: 'validation/failed' });
      return;
    }
    const job = await patTarget(request, reply);
    if (!job) return;
    const [updated] = await db
      .update(repairJobs)
      .set({ isElectrical: body.isElectrical, updatedAt: new Date() })
      .where(eq(repairJobs.id, job.id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.electrical_changed',
      entityType: 'repair_job',
      entityId: job.id,
      metadata: { isElectrical: body.isElectrical },
    });
    return withoutVisitorToken(updated);
  });

  app.patch('/api/repairer/jobs/:id/accept', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    if (['completed', 'cannot_repair', 'returned', 'abandoned'].includes(existing.status)) {
      reply.code(409).send({ error: 'Job is already finished', code: 'job/already_finished' });
      return;
    }
    if (existing.status === 'in_progress' && (existing.repairerId === me.sub || existing.repairer2Id === me.sub)) {
      // Already mine — no-op
      return withoutVisitorToken(existing);
    }
    const isTakeover = existing.status === 'in_progress' && existing.repairerId && existing.repairerId !== me.sub;
    const previousRepairerId = existing.repairerId;
    const [updated] = await db
      .update(repairJobs)
      .set({
        status: 'in_progress',
        repairerId: me.sub,
        repairer2Id: existing.repairer2Id === me.sub ? null : existing.repairer2Id,
        acceptedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: isTakeover ? 'repair.taken_over' : 'repair.accepted',
      entityType: 'repair_job',
      entityId: id,
      metadata: isTakeover ? { previousRepairerId } : undefined,
    });
    return withoutVisitorToken(updated);
  });

  // Put a repair in someone else's name. A volunteer may not carry a phone or
  // may not be signed in, so the person running the queue assigns the work for
  // them. The assigned repairer is kept when anyone records the outcome, so
  // the repair stays credited to the person who did it.
  app.patch('/api/repairer/jobs/:id/assign', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const body = (request.body ?? {}) as { repairerId?: unknown; repairer2Id?: unknown };
    const repairerId = body.repairerId;
    const hasSecond = Object.prototype.hasOwnProperty.call(body, 'repairer2Id');
    const repairer2Id = hasSecond ? (body.repairer2Id as string | null) : undefined;
    if (!(repairerId === null || typeof repairerId === 'string')) {
      reply.code(400).send({ error: 'Choose a repairer', code: 'validation/failed' });
      return;
    }
    if (hasSecond && !(repairer2Id === null || typeof repairer2Id === 'string')) {
      reply.code(400).send({ error: 'Choose a second repairer, or leave it empty', code: 'validation/failed' });
      return;
    }
    if (repairerId === null && repairer2Id) {
      reply.code(400).send({ error: 'Choose the first repairer before the second', code: 'validation/failed' });
      return;
    }
    if (typeof repairerId === 'string' && repairer2Id === repairerId) {
      reply.code(400).send({ error: 'The two repairers must be different', code: 'validation/failed' });
      return;
    }
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    if (['completed', 'cannot_repair', 'returned', 'abandoned'].includes(existing.status)) {
      reply.code(409).send({ error: 'Job is already finished', code: 'job/already_finished' });
      return;
    }

    if (repairerId === null) {
      if (existing.repairerId === null && existing.repairer2Id === null) return withoutVisitorToken(existing);
      const [updated] = await db
        .update(repairJobs)
        .set({ status: 'waiting', repairerId: null, repairer2Id: null, acceptedAt: null, updatedAt: new Date() })
        .where(eq(repairJobs.id, id))
        .returning();
      await audit({
        request,
        actorId: me.sub,
        actorType: me.role,
        action: 'repair.unassigned',
        entityType: 'repair_job',
        entityId: id,
        metadata: { previousRepairerId: existing.repairerId, previousRepairer2Id: existing.repairer2Id },
      });
      return withoutVisitorToken(updated);
    }

    const [target] = await db
      .select({ id: users.id, displayName: users.displayName, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, repairerId))
      .limit(1);
    if (!target || !target.isActive) {
      reply.code(400).send({ error: 'That volunteer is not in the hub', code: 'user/not_found' });
      return;
    }

    // A second repairer is optional; the same person cannot hold both places.
    const wantedSecond = repairer2Id === undefined ? existing.repairer2Id : repairer2Id;
    const secondId = wantedSecond === null || wantedSecond === target.id ? null : wantedSecond;
    let secondName: string | null = null;
    if (secondId) {
      const [second] = await db
        .select({ id: users.id, displayName: users.displayName, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, secondId))
        .limit(1);
      if (!second || !second.isActive) {
        reply.code(400).send({ error: 'That second volunteer is not in the hub', code: 'user/not_found' });
        return;
      }
      secondName = second.displayName;
    }

    if (
      existing.repairerId === target.id &&
      existing.repairer2Id === secondId &&
      existing.status === 'in_progress'
    ) {
      return withoutVisitorToken(existing);
    }

    // A waiting item starts as soon as it is given to someone. A paused one
    // stays paused until the visitor brings the part back, whoever will do it.
    const starts = existing.status === 'waiting';
    const [updated] = await db
      .update(repairJobs)
      .set({
        status: starts ? 'in_progress' : existing.status,
        repairerId: target.id,
        repairer2Id: secondId,
        acceptedAt: starts ? new Date() : existing.acceptedAt,
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.assigned',
      entityType: 'repair_job',
      entityId: id,
      metadata: {
        repairerId: target.id,
        repairerName: target.displayName,
        repairer2Id: secondId,
        repairer2Name: secondName,
        previousRepairerId: existing.repairerId,
        previousRepairer2Id: existing.repairer2Id,
      },
    });
    return withoutVisitorToken(updated);
  });

  app.patch('/api/repairer/jobs/:id/release', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    // Anyone on the team may put an item back, including the person running
    // the queue on behalf of a repairer who is not signed in.
    const [updated] = await db
      .update(repairJobs)
      .set({ status: 'waiting', repairerId: null, repairer2Id: null, acceptedAt: null, updatedAt: new Date() })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.released',
      entityType: 'repair_job',
      entityId: id,
    });
    return withoutVisitorToken(updated);
  });

  app.patch('/api/repairer/jobs/:id/complete', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      outcome: 'completed' | 'cannot_repair' | 'awaiting_return' | 'abandoned';
      outcomeNotes?: string;
      partsUsed?: string;
      environmentalSavingKg?: number | null;
      /** Lets a repairer correct what the visitor picked. */
      co2FactorId?: string | null;
      /** How hard the repairer found it: easy, medium or hard. */
      repairDifficulty?: 'easy' | 'medium' | 'hard' | null;
      /** The PAT test, recorded in the same step as finishing. */
      pat?: { result?: unknown; notes?: unknown } | null;
    };
    const me = request.auth!;
    if (!['completed', 'cannot_repair', 'awaiting_return', 'abandoned'].includes(body?.outcome)) {
      reply.code(400).send({ error: 'Outcome required', code: 'validation/failed' });
      return;
    }
    // The same limits as an admin's edit. The CO2 figure reaches the public
    // pages and the shared figures, so it must be a real, sensible number.
    const kg = body.environmentalSavingKg;
    if (kg !== undefined && kg !== null && (typeof kg !== 'number' || !Number.isFinite(kg) || kg < 0 || kg > MAX_CO2_SAVING_KG)) {
      reply.code(400).send({ error: `The CO2 saving must be between 0 and ${MAX_CO2_SAVING_KG} kg`, code: 'validation/failed' });
      return;
    }
    const tooLong = (v: unknown, max: number) => v !== undefined && v !== null && (typeof v !== 'string' || v.length > max);
    if (tooLong(body.outcomeNotes, 2000) || tooLong(body.partsUsed, 500)) {
      reply.code(400).send({ error: 'Notes are too long', code: 'validation/failed' });
      return;
    }
    // Undefined keeps whatever was recorded before; null clears it.
    let repairDifficulty: 'easy' | 'medium' | 'hard' | null | undefined;
    if (body.repairDifficulty !== undefined) {
      if (body.repairDifficulty === null) {
        repairDifficulty = null;
      } else {
        const parsed = repairDifficultySchema.safeParse(body.repairDifficulty);
        if (!parsed.success) {
          reply.code(400).send({
            error: 'Choose Easy, Medium or Difficult for the repair',
            code: 'validation/failed',
          });
          return;
        }
        repairDifficulty = parsed.data;
      }
    }
    // "Awaiting return" pauses a repair rather than finishing it: the visitor
    // is coming back with a part at a later session. So it does not count
    // towards a repairer's total and it does not set completedAt.
    const isPaused = body.outcome === 'awaiting_return';
    const [existing] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    // Anyone on the team may record the outcome, including the person running
    // the queue for a repairer who is not signed in. The repair stays in the
    // assigned repairer's name and counts towards their total.

    // PAT testing. While the cafe does PAT tests, an electrical item cannot
    // be marked as fixed until a result is recorded, and an item that failed
    // cannot be marked as fixed at all: it is not safe to take home.
    const { patTestingEnabled } = await cafeFeatures();
    let pat: { result: PatResult; notes: string | null } | null = null;
    if (patTestingEnabled && body.pat) {
      const parsedPat = patRecordSchema.safeParse(body.pat);
      if (!parsedPat.success) {
        reply.code(400).send({ error: 'Choose Passed, Failed or Not needed for the PAT test', code: 'validation/failed' });
        return;
      }
      pat = { result: parsedPat.data.result, notes: parsedPat.data.notes?.trim() || null };
    }
    if (patTestingEnabled && body.outcome === 'completed') {
      const [category] = existing.itemCategoryId
        ? await db
            .select({ isElectrical: skillCategories.isElectrical })
            .from(skillCategories)
            .where(eq(skillCategories.id, existing.itemCategoryId))
            .limit(1)
        : [];
      if (needsPatTest(true, existing.isElectrical, category?.isElectrical)) {
        const result = pat?.result ?? existing.patResult;
        if (!result) {
          reply.code(400).send({
            error: 'This is an electrical item. Record the PAT test result before you mark it as fixed.',
            code: 'pat/required',
          });
          return;
        }
        if (result === 'fail') {
          reply.code(400).send({
            error: 'This item failed its PAT test, so it cannot be marked as fixed. Choose "Could not fix", or test it again.',
            code: 'pat/failed',
          });
          return;
        }
      }
    }

    // Work the saving out from the kind of thing it is. A number typed in by
    // hand always wins: whoever did that has looked at the actual item.
    const factorId =
      body.co2FactorId !== undefined ? body.co2FactorId : existing.co2FactorId ?? null;
    const manualKg =
      body.environmentalSavingKg !== undefined && body.environmentalSavingKg !== null
        ? body.environmentalSavingKg
        : null;
    const saving = await resolveSaving({ factorId, manualKg });

    const [updated] = await db
      .update(repairJobs)
      .set({
        status: body.outcome,
        outcomeNotes: body.outcomeNotes ?? existing.outcomeNotes ?? null,
        partsUsed: body.partsUsed ?? existing.partsUsed ?? null,
        repairDifficulty: repairDifficulty !== undefined ? repairDifficulty : existing.repairDifficulty,
        co2FactorId: factorId,
        co2SavingKg: saving.savingKg === null ? null : String(saving.savingKg),
        co2SavingSource: saving.source,
        environmentalSavingKg:
          body.environmentalSavingKg !== undefined && body.environmentalSavingKg !== null
            ? String(body.environmentalSavingKg)
            : existing.environmentalSavingKg,
        completedAt: isPaused ? null : new Date(),
        ...(pat
          ? { patResult: pat.result, patNotes: pat.notes, patTestedAt: new Date(), patTestedBy: me.sub }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();

    // Count a repair once, when it is first finished. Saving a finished repair
    // again, to correct a note, must not add to the repairer's total.
    const wasFinished = existing.status === 'completed' || existing.status === 'cannot_repair' || existing.status === 'abandoned';
    const credited = [existing.repairerId, existing.repairer2Id].filter(
      (id, index, all): id is string => Boolean(id) && all.indexOf(id) === index,
    );
    if (credited.length && !isPaused && body.outcome !== 'abandoned' && !wasFinished) {
      for (const userId of credited) {
        await db.run(sql`UPDATE users SET repair_count_cache = repair_count_cache + 1 WHERE id = ${userId}`);
      }
    }

    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: `repair.${body.outcome}`,
      entityType: 'repair_job',
      entityId: id,
    });
    return withoutVisitorToken(updated);
  });

  // The visitor's own verdict, recorded at the exit. Optional: a cafe that does
  // not ask simply never calls this. Sending `satisfaction: null` clears an
  // answer given by mistake.
  app.patch('/api/repairer/jobs/:id/feedback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    if (!(await cafeFeatures()).askSatisfactionEnabled) {
      reply.code(404).send({ error: 'The exit question is switched off', code: 'feedback/off' });
      return;
    }
    const parsed = jobFeedbackSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: 'Validation failed', code: 'validation/failed', details: parsed.error.flatten() });
      return;
    }
    const [existing] = await db.select({ id: repairJobs.id }).from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!existing) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    const { satisfaction, satisfactionComment } = parsed.data;
    const [updated] = await db
      .update(repairJobs)
      .set({
        satisfaction,
        satisfactionComment: satisfactionComment ?? null,
        updatedAt: new Date(),
      })
      .where(eq(repairJobs.id, id))
      .returning();
    await audit({
      request,
      actorId: me.sub,
      actorType: me.role,
      action: 'repair.feedback',
      entityType: 'repair_job',
      entityId: id,
      metadata: { satisfaction },
    });
    return withoutVisitorToken(updated);
  });

  app.post('/api/repairer/jobs/:id/image', async (request, reply) => {
    const { id } = request.params as { id: string };
    const me = request.auth!;
    const stageQuery = (request.query as { stage?: string }).stage;
    const stage =
      stageQuery === 'completed'
        ? 'completed'
        : stageQuery === 'check_in'
          ? 'check_in'
          : 'during_repair';
    const file = await request.file();
    if (!file) {
      reply.code(400).send({ error: 'No file provided', code: 'upload/missing' });
      return;
    }
    const [job] = await db.select().from(repairJobs).where(eq(repairJobs.id, id)).limit(1);
    if (!job) {
      reply.code(404).send({ error: 'Job not found', code: 'job/not_found' });
      return;
    }
    const buf = await file.toBuffer();
    try {
      const saved = await saveValidatedImage(buf, file.mimetype, `repairs/${id}`, {
        maxLongestEdge: 2000,
        quality: 0.82,
      });
      const [img] = await db
        .insert(repairImages)
        .values({
          repairJobId: id,
          filePath: saved.relativePath,
          fileSizeBytes: saved.size,
          mimeType: saved.mimeType,
          stage,
          takenBy: me.sub,
        })
        .returning();
      return { id: img.id, url: saved.url, stage };
    } catch (err) {
      request.log.warn({ err }, 'image upload failed');
      reply.code(400).send({ error: 'Could not process image', code: 'upload/invalid' });
    }
  });

  app.get('/api/repairer/history', async (request) => {
    const me = request.auth!;
    const q = request.query as { page?: string; perPage?: string };
    const page = Math.max(1, Number(q.page ?? 1));
    const perPage = Math.min(100, Number(q.perPage ?? 25));
    const offset = (page - 1) * perPage;

    const [{ total }] = await db
      .select({ total: count() })
      .from(repairJobs)
      .where(or(eq(repairJobs.repairerId, me.sub), eq(repairJobs.repairer2Id, me.sub)));

    const rows = await db
      .select({
        id: repairJobs.id,
        jobNumber: repairJobs.jobNumber,
        cardNumber: repairJobs.cardNumber,
        itemDescription: repairJobs.itemDescription,
        status: repairJobs.status,
        completedAt: repairJobs.completedAt,
        createdAt: repairJobs.createdAt,
        category: skillCategories.name,
        eventDate: events.date,
        eventName: events.name,
      })
      .from(repairJobs)
      .leftJoin(skillCategories, eq(skillCategories.id, repairJobs.itemCategoryId))
      .innerJoin(events, eq(events.id, repairJobs.eventId))
      .where(or(eq(repairJobs.repairerId, me.sub), eq(repairJobs.repairer2Id, me.sub)))
      .orderBy(desc(repairJobs.createdAt))
      .limit(perPage)
      .offset(offset);

    return {
      data: rows,
      meta: { page, perPage, total: Number(total), totalPages: Math.ceil(Number(total) / perPage) },
    };
  });

  app.get('/api/repairer/stats', async (request) => {
    const me = request.auth!;
    const allJobs = await db
      .select({ status: repairJobs.status, category: skillCategories.name })
      .from(repairJobs)
      .leftJoin(skillCategories, eq(skillCategories.id, repairJobs.itemCategoryId))
      .where(or(eq(repairJobs.repairerId, me.sub), eq(repairJobs.repairer2Id, me.sub)));
    const completed = allJobs.filter((j) => j.status === 'completed').length;
    const closed = allJobs.filter((j) => ['completed', 'cannot_repair'].includes(j.status)).length;
    const successRate = closed > 0 ? Math.round((completed / closed) * 100) : 0;
    const counts: Record<string, number> = {};
    for (const j of allJobs) {
      const k = j.category ?? 'Other';
      counts[k] = (counts[k] ?? 0) + 1;
    }
    const busiest = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return {
      total: allJobs.length,
      successRate,
      busiestCategory: busiest,
    };
  });
}

import type { App } from '../../lib/router.js';
import { db, execute } from '../../db/index.js';
import { cafes } from '../../db/schema.js';
import { sql } from 'drizzle-orm';
import { MAX_REPAIR_MINUTES } from '@circularity/shared';
import { linuxStatsForEvent } from '../../services/linux.js';
import { addMonthsIso, localToday } from '../../lib/dates.js';

// ─── Stats: kept deliberately small and useful ─────────────────────
// The dashboard surfaces "what we did, how often, who, and how long".
// Each endpoint accepts an optional ?range=3m|6m|12m|all and clamps to
// the past N months of events (anchored on `events.date`, not the
// repair created_at — events are the meaningful unit of activity).

type Range = '3m' | '6m' | '12m' | 'all';

function parseRange(v: unknown): Range {
  return v === '3m' || v === '6m' || v === 'all' ? v : '12m';
}

/** Returns a SQL fragment like `AND e.date >= '2025-10-07'` (12 months ago in
 *  the cafe's own calendar), or empty when the caller wants the full history. */
function rangeFilter(range: Range, column: string) {
  if (range === 'all') return sql``;
  const months = range === '3m' ? 3 : range === '6m' ? 6 : 12;
  return sql`AND ${sql.raw(column)} >= ${addMonthsIso(localToday(), -months)}`;
}

// How long a repair took, in minutes. Times are stored in milliseconds, so this
// is Postgres's EXTRACT(EPOCH FROM (completed_at - accepted_at)) / 60.
const DURATION_MIN = sql.raw('((rj.completed_at - rj.accepted_at) / 60000.0)');
const DURATION_MIN_BARE = sql.raw('((completed_at - accepted_at) / 60000.0)');

// Which repairs count towards repair times: taken on, finished, and done in
// under MAX_REPAIR_MINUTES. One finished at a later session would otherwise
// count the weeks in between, and a single one can turn an average of minutes
// into hundreds of hours. The live board uses the same limit.
const TIMED_WHERE = (p: string) =>
  `${p}accepted_at IS NOT NULL AND ${p}completed_at IS NOT NULL AND ${p}completed_at > ${p}accepted_at ` +
  `AND ${p}status <> 'abandoned' AND ${p}completed_at - ${p}accepted_at < ${MAX_REPAIR_MINUTES * 60_000}`;
const TIMED = sql.raw(TIMED_WHERE('rj.'));
const TIMED_BARE = sql.raw(TIMED_WHERE(''));

export async function adminStatsRoutes(app: App): Promise<void> {
  // ── Period summary: events, repairs, success rate, volunteers ──────
  // Averages are computed over events that actually took place (status
  // 'active' or 'completed') so cancelled / scheduled-future events don't
  // skew the "repairs per event" figure.
  app.get('/api/admin/stats/overview', async (request) => {
    const range = parseRange((request.query as { range?: string }).range);
    const filter = rangeFilter(range, 'e.date');

    const eventRows = await execute(sql`
      SELECT
        COUNT(DISTINCT e.id) AS event_count,
        COUNT(rj.id) AS repair_count,
        COUNT(rj.id) FILTER (WHERE rj.status = 'completed') AS completed,
        COUNT(rj.id) FILTER (WHERE rj.status = 'cannot_repair') AS cannot_repair,
        COUNT(rj.id) FILTER (WHERE rj.status = 'returned') AS returned,
        COUNT(rj.id) FILTER (WHERE rj.status = 'abandoned') AS abandoned,
        (
          SELECT COUNT(*) FROM (
            SELECT rj2.repairer_id AS uid
              FROM repair_jobs rj2 JOIN events e ON e.id = rj2.event_id
             WHERE e.status IN ('completed','active') ${filter} AND rj2.repairer_id IS NOT NULL
            UNION
            SELECT rj2.repairer2_id
              FROM repair_jobs rj2 JOIN events e ON e.id = rj2.event_id
             WHERE e.status IN ('completed','active') ${filter} AND rj2.repairer2_id IS NOT NULL
          )
        ) AS repairer_count,
        COALESCE(SUM(rj.co2_saving_kg) FILTER (WHERE rj.status = 'completed'), 0) AS savings_kg,
        COALESCE(SUM(rj.weight_kg) FILTER (WHERE rj.status = 'completed'), 0) AS fixed_weight_kg,
        COALESCE(SUM(rj.donation_amount), 0) AS donations,
        COUNT(rj.id) FILTER (WHERE rj.satisfaction = 'satisfied') AS satisfied,
        COUNT(rj.id) FILTER (WHERE rj.satisfaction = 'not_satisfied') AS not_satisfied,
        COALESCE(AVG(${DURATION_MIN})
                 FILTER (WHERE ${TIMED}), 0) AS avg_duration_min
      FROM events e
      LEFT JOIN repair_jobs rj ON rj.event_id = e.id
      WHERE e.status IN ('completed','active') ${filter}
    `);
    const r: any = eventRows.rows[0] ?? {};
    const completed = Number(r.completed ?? 0);
    const closed = completed + Number(r.cannot_repair ?? 0);
    const eventCount = Number(r.event_count ?? 0);
    const repairCount = Number(r.repair_count ?? 0);
    const satisfied = Number(r.satisfied ?? 0);
    const notSatisfied = Number(r.not_satisfied ?? 0);

    // Items that were paused for a part in an earlier session and came back.
    // Counts the follow-up jobs, so "fixed" and "could not fix" answer what
    // happened after the visitor returned.
    const standbyRows = await execute(sql`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE rj.status = 'completed') AS fixed,
        COUNT(*) FILTER (WHERE rj.status = 'cannot_repair') AS not_fixed,
        COUNT(*) FILTER (WHERE rj.status IN ('waiting','in_progress','awaiting_return')) AS open,
        COUNT(*) FILTER (WHERE rj.status = 'abandoned') AS abandoned
      FROM repair_jobs rj
      JOIN events e ON e.id = rj.event_id
      WHERE rj.previous_job_id IS NOT NULL
        AND e.status IN ('completed','active') ${filter}
    `);
    const s: any = standbyRows.rows[0] ?? {};

    return {
      range,
      eventCount,
      repairCount,
      completedCount: completed,
      cannotRepairCount: Number(r.cannot_repair ?? 0),
      returnedCount: Number(r.returned ?? 0),
      abandonedCount: Number(r.abandoned ?? 0),
      successRate: closed > 0 ? Math.round((completed / closed) * 100) : 0,
      repairerCount: Number(r.repairer_count ?? 0),
      avgDurationMin: Math.round(Number(r.avg_duration_min ?? 0)),
      avgRepairsPerEvent: eventCount > 0 ? Math.round((repairCount / eventCount) * 10) / 10 : 0,
      environmentalSavingKg: Number(r.savings_kg ?? 0),
      // The weight of the items that were fixed, in kilograms: what was kept
      // out of the bin. Zero when the cafe does not weigh items.
      fixedWeightKg: Math.round(Number(r.fixed_weight_kg ?? 0) * 100) / 100,
      // Money given at the exit. A donation is not tied to a successful
      // repair, so every recorded amount counts.
      donations: Math.round(Number(r.donations ?? 0) * 100) / 100,
      // How visitors answered at the exit. Null when nobody answered, so a
      // cafe that does not ask never shows a meaningless figure.
      satisfactionRate: satisfied + notSatisfied > 0 ? Math.round((satisfied / (satisfied + notSatisfied)) * 100) : null,
      satisfactionCount: satisfied + notSatisfied,
      // Items that came back after being paused for a part. They are counted
      // separately so the original session and the return are not confused.
      standbyCount: Number(s.total ?? 0),
      standbyFixedCount: Number(s.fixed ?? 0),
      standbyNotFixedCount: Number(s.not_fixed ?? 0),
      standbyOpenCount: Number(s.open ?? 0),
      standbyAbandonedCount: Number(s.abandoned ?? 0),
    };
  });

  // ── 12-month activity heatmap (one row per event day) ─────────────
  // Anchored on the event date so the heatmap rhythm is "which days did
  // we hold a cafe and how busy was it". Range is fixed at 12 months —
  // independent of the page period selector — to give a stable rhythm.
  app.get('/api/admin/stats/heatmap', async () => {
    const rows = await execute(sql`
      SELECT
        e.date AS day,
        COUNT(DISTINCT e.id) AS events,
        COUNT(rj.id) AS repairs,
        COUNT(rj.id) FILTER (WHERE rj.status = 'completed') AS completed
      FROM events e
      LEFT JOIN repair_jobs rj ON rj.event_id = e.id
      WHERE e.status IN ('completed','active')
        AND e.date >= ${addMonthsIso(localToday(), -12)}
        AND e.date <= ${localToday()}
      GROUP BY e.date
      ORDER BY e.date
    `);
    return rows.rows.map((r: any) => ({
      day: r.day,
      events: Number(r.events ?? 0),
      repairs: Number(r.repairs ?? 0),
      completed: Number(r.completed ?? 0),
    }));
  });

  // ── Events list with per-event summary (newest first) ─────────────
  app.get('/api/admin/stats/events', async (request) => {
    const range = parseRange((request.query as { range?: string }).range);
    const filter = rangeFilter(range, 'e.date');
    const rows = await execute(sql`
      SELECT
        e.id,
        e.name,
        e.date AS date,
        e.status,
        v.name AS venue_name,
        COUNT(rj.id) AS repair_count,
        COUNT(rj.id) FILTER (WHERE rj.status = 'completed') AS completed,
        COUNT(rj.id) FILTER (WHERE rj.status = 'cannot_repair') AS cannot_repair,
        (
          SELECT COUNT(*) FROM (
            SELECT rj2.repairer_id AS uid FROM repair_jobs rj2
             WHERE rj2.event_id = e.id AND rj2.repairer_id IS NOT NULL
            UNION
            SELECT rj2.repairer2_id FROM repair_jobs rj2
             WHERE rj2.event_id = e.id AND rj2.repairer2_id IS NOT NULL
          )
        ) AS repairer_count,
        COALESCE(AVG(${DURATION_MIN})
                 FILTER (WHERE ${TIMED}), 0) AS avg_duration_min
      FROM events e
      JOIN venues v ON v.id = e.venue_id
      LEFT JOIN repair_jobs rj ON rj.event_id = e.id
      WHERE e.status IN ('completed','active') ${filter}
      GROUP BY e.id, e.name, e.date, e.status, v.name
      ORDER BY e.date DESC, e.start_time DESC
    `);
    return rows.rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      date: r.date,
      status: r.status,
      venueName: r.venue_name,
      repairCount: Number(r.repair_count ?? 0),
      completedCount: Number(r.completed ?? 0),
      cannotRepairCount: Number(r.cannot_repair ?? 0),
      repairerCount: Number(r.repairer_count ?? 0),
      avgDurationMin: Math.round(Number(r.avg_duration_min ?? 0)),
    }));
  });

  // ── Single-event drill-down: totals + volunteers + categories + jobs ─
  app.get('/api/admin/stats/events/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const eventRows = await execute(sql`
      SELECT
        e.id,
        e.name,
        e.date AS date,
        e.start_time AS start_time,
        e.end_time AS end_time,
        e.status,
        v.name AS venue_name,
        v.address AS venue_address
      FROM events e
      JOIN venues v ON v.id = e.venue_id
      WHERE e.id = ${id}
      LIMIT 1
    `);
    const event: any = eventRows.rows[0];
    if (!event) {
      reply.code(404).send({ error: 'Event not found', code: 'event/not_found' });
      return;
    }

    const totalsRows = await execute(sql`
      SELECT
        COUNT(*) AS repair_count,
        COUNT(*) FILTER (WHERE status = 'completed') AS completed,
        COUNT(*) FILTER (WHERE status = 'cannot_repair') AS cannot_repair,
        COUNT(*) FILTER (WHERE status = 'returned') AS returned,
        COUNT(*) FILTER (WHERE status = 'abandoned') AS abandoned,
        COUNT(*) FILTER (WHERE status IN ('waiting','in_progress')) AS open_count,
        COALESCE(SUM(co2_saving_kg) FILTER (WHERE status = 'completed'), 0) AS savings_kg,
        COALESCE(SUM(weight_kg) FILTER (WHERE status = 'completed'), 0) AS saved_weight_kg,
        COALESCE(SUM(donation_amount), 0) AS donations,
        COALESCE(AVG(${DURATION_MIN_BARE})
                 FILTER (WHERE ${TIMED_BARE}), 0) AS avg_duration_min,
        COALESCE(SUM(${DURATION_MIN_BARE})
                 FILTER (WHERE ${TIMED_BARE}), 0) AS total_duration_min
      FROM repair_jobs WHERE event_id = ${id}
    `);
    const t: any = totalsRows.rows[0] ?? {};
    const completed = Number(t.completed ?? 0);
    const closed = completed + Number(t.cannot_repair ?? 0);

    const repairersRows = await execute(sql`
      WITH rj AS (
        SELECT id, repairer_id AS user_id, status, accepted_at, completed_at
        FROM repair_jobs
        WHERE event_id = ${id} AND repairer_id IS NOT NULL
        UNION
        SELECT id, repairer2_id AS user_id, status, accepted_at, completed_at
        FROM repair_jobs
        WHERE event_id = ${id} AND repairer2_id IS NOT NULL
      )
      SELECT
        u.id,
        u.display_name AS display_name,
        COUNT(rj.id) AS count,
        COUNT(rj.id) FILTER (WHERE rj.status = 'completed') AS completed,
        COALESCE(AVG(${DURATION_MIN})
                 FILTER (WHERE ${TIMED}), 0) AS avg_duration_min
      FROM rj
      JOIN users u ON u.id = rj.user_id
      GROUP BY u.id, u.display_name
      ORDER BY count DESC, u.display_name
    `);

    const categoriesRows = await execute(sql`
      SELECT
        sc.id,
        sc.name,
        sc.icon,
        sc.colour,
        COUNT(rj.id) AS count,
        COUNT(rj.id) FILTER (WHERE rj.status = 'completed') AS completed
      FROM repair_jobs rj
      LEFT JOIN skill_categories sc ON sc.id = rj.item_category_id
      WHERE rj.event_id = ${id}
      GROUP BY sc.id, sc.name, sc.icon, sc.colour
      ORDER BY count DESC NULLS LAST, sc.name
    `);

    const jobsRows = await execute(sql`
      SELECT
        rj.id,
        rj.job_number AS job_number,
        rj.card_number AS card_number,
        rj.item_description AS item_description,
        rj.item_brand AS item_brand,
        rj.status,
        rj.co2_saving_kg AS env_saving,
        CASE WHEN ${TIMED} THEN ${DURATION_MIN} END AS duration_min,
        CASE WHEN rj.accepted_at IS NOT NULL AND rj.completed_at IS NOT NULL AND NOT (${TIMED}) THEN 1 ELSE 0 END
          AS finished_later,
        u.display_name AS repairer_name,
        u2.display_name AS repairer2_name,
        creator.display_name AS created_by_name,
        sc.name AS category_name,
        sc.icon AS category_icon,
        sc.colour AS category_colour
      FROM repair_jobs rj
      LEFT JOIN users u ON u.id = rj.repairer_id
      LEFT JOIN users u2 ON u2.id = rj.repairer2_id
      LEFT JOIN users creator ON creator.id = rj.created_by_id
      LEFT JOIN skill_categories sc ON sc.id = rj.item_category_id
      WHERE rj.event_id = ${id}
      ORDER BY rj.created_at
    `);

    // Linux help is something a cafe offers at an ordinary session rather than
    // a separate event, so the report for a session covers both. Null when the
    // cafe does not run Linux, or nothing was written up here, and the page
    // then leaves the block out.
    const [cafeRow] = await db.select({ linuxEnabled: cafes.linuxEnabled }).from(cafes).limit(1);
    const linux = cafeRow?.linuxEnabled ? await linuxStatsForEvent(id) : null;

    return {
      event: {
        id: event.id,
        name: event.name,
        date: event.date,
        startTime: event.start_time,
        endTime: event.end_time,
        status: event.status,
        venueName: event.venue_name,
        venueAddress: event.venue_address,
      },
      linux,
      totals: {
        repairCount: Number(t.repair_count ?? 0),
        completedCount: completed,
        cannotRepairCount: Number(t.cannot_repair ?? 0),
        returnedCount: Number(t.returned ?? 0),
        abandonedCount: Number(t.abandoned ?? 0),
        openCount: Number(t.open_count ?? 0),
        successRate: closed > 0 ? Math.round((completed / closed) * 100) : 0,
        avgDurationMin: Math.round(Number(t.avg_duration_min ?? 0)),
        totalDurationMin: Math.round(Number(t.total_duration_min ?? 0)),
        environmentalSavingKg: Number(t.savings_kg ?? 0),
        savedWeightKg: Math.round(Number(t.saved_weight_kg ?? 0) * 100) / 100,
        donations: Math.round(Number(t.donations ?? 0) * 100) / 100,
      },
      repairers: repairersRows.rows.map((r: any) => ({
        id: r.id,
        displayName: r.display_name,
        count: Number(r.count ?? 0),
        completedCount: Number(r.completed ?? 0),
        avgDurationMin: Math.round(Number(r.avg_duration_min ?? 0)),
      })),
      categories: categoriesRows.rows.map((r: any) => ({
        id: r.id ?? null,
        name: r.name ?? 'Uncategorised',
        icon: r.icon ?? null,
        colour: r.colour ?? null,
        count: Number(r.count ?? 0),
        completedCount: Number(r.completed ?? 0),
      })),
      jobs: jobsRows.rows.map((r: any) => ({
        id: r.id,
        jobNumber: r.job_number,
        cardNumber: r.card_number == null ? null : Number(r.card_number),
        itemDescription: r.item_description,
        itemBrand: r.item_brand,
        status: r.status,
        environmentalSavingKg: r.env_saving == null ? null : Number(r.env_saving),
        durationMin: r.duration_min == null ? null : Math.round(Number(r.duration_min)),
        // Finished, but it took 4 hours or more, so it was most likely closed
        // after the session. It has no repair time.
        finishedLater: Number(r.finished_later) === 1,
        repairerName: r.repairer_name,
        repairer2Name: r.repairer2_name,
        createdByName: r.created_by_name,
        categoryName: r.category_name,
        categoryIcon: r.category_icon,
        categoryColour: r.category_colour,
      })),
    };
  });

  // ── Where visitors live, and how they heard about us ───────────────
  // Grouped loosely: the city is free text, so "Nice" and " nice " are one
  // row. Answers with no value are counted separately rather than hidden.
  app.get('/api/admin/stats/audience', async (request) => {
    const range = parseRange((request.query as { range?: string }).range);
    const filter = rangeFilter(range, 'e.date');

    const cityRows = await execute(sql`
      SELECT
        MIN(TRIM(rj.customer_city)) AS city,
        COUNT(*) AS count
      FROM repair_jobs rj
      JOIN events e ON e.id = rj.event_id
      WHERE e.status IN ('completed','active') ${filter}
        AND rj.customer_city IS NOT NULL
        AND TRIM(rj.customer_city) <> ''
      GROUP BY LOWER(TRIM(rj.customer_city))
      ORDER BY count DESC, city
      LIMIT 30
    `);

    const sourceRows = await execute(sql`
      SELECT
        rj.referral_source AS source,
        COUNT(*) AS count
      FROM repair_jobs rj
      JOIN events e ON e.id = rj.event_id
      WHERE e.status IN ('completed','active') ${filter}
        AND rj.referral_source IS NOT NULL
        AND TRIM(rj.referral_source) <> ''
      GROUP BY rj.referral_source
      ORDER BY count DESC
    `);

    const totalsRows = await execute(sql`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE rj.customer_city IS NULL OR TRIM(rj.customer_city) = '') AS missing_city,
        COUNT(*) FILTER (WHERE rj.referral_source IS NULL OR TRIM(rj.referral_source) = '') AS missing_source
      FROM repair_jobs rj
      JOIN events e ON e.id = rj.event_id
      WHERE e.status IN ('completed','active') ${filter}
    `);
    const t: any = totalsRows.rows[0] ?? {};

    return {
      range,
      total: Number(t.total ?? 0),
      missingCity: Number(t.missing_city ?? 0),
      missingSource: Number(t.missing_source ?? 0),
      cities: cityRows.rows.map((r: any) => ({ city: r.city, count: Number(r.count ?? 0) })),
      sources: sourceRows.rows.map((r: any) => ({ source: r.source, count: Number(r.count ?? 0) })),
    };
  });
}

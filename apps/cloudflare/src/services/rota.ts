// =============================================================================
//  Opening a session's volunteer sign-up board
//  ---------------------------------------------------------------------------
//  A board needs a public token and at least one role before a link can go in
//  an invitation. The normal admin flow opens it by hand; automatic invitations
//  need the same thing, so both use this helper.
// =============================================================================
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { cafes, eventRoles, events } from '../db/schema.js';
import { randomToken } from '../utils/tokens.js';

/** The roles this cafe usually fills. Used the first time a board is opened. */
export const DEFAULT_ROLES: Array<{ label: string; capacity: number | null }> = [
  { label: "Table d'accueil", capacity: 2 },
  { label: 'Installation salle – 13h30', capacity: 5 },
  { label: 'Réparation', capacity: null },
  { label: 'Couture', capacity: null },
  { label: 'Navette', capacity: 2 },
  { label: 'Préparation de gâteau, biscuits', capacity: null },
  { label: 'Table de sortie', capacity: 2 },
];

export interface OpenedBoard {
  token: string;
  /** The link volunteers can open, or null when the cafe has no public URL. */
  shareUrl: string | null;
}

/**
 * Make sure this session has a sign-up token, default roles and an open board.
 * It is safe to call when the board is already open.
 */
export async function ensureSignupBoard(eventId: string): Promise<OpenedBoard> {
  const [event] = await db
    .select({ id: events.id, signupToken: events.signupToken })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!event) throw new Error('Event not found');

  let token = event.signupToken;
  if (!token) token = randomToken(16);

  const roles = await db.select({ id: eventRoles.id }).from(eventRoles).where(eq(eventRoles.eventId, eventId));
  if (roles.length === 0) {
    await db
      .insert(eventRoles)
      .values(DEFAULT_ROLES.map((role, index) => ({ eventId, label: role.label, capacity: role.capacity, sortOrder: index })));
  }

  await db.update(events).set({ signupToken: token, signupOpen: true, updatedAt: new Date() }).where(eq(events.id, eventId));

  const [cafe] = await db.select({ publicUrl: cafes.publicUrl }).from(cafes).limit(1);
  const base = (cafe?.publicUrl ?? '').replace(/\/$/, '');
  return { token, shareUrl: base ? `${base}/rota/${token}` : null };
}

export type UserRole = 'super_admin' | 'admin' | 'repairer';

/**
 * How a visitor heard about the cafe. Stored on the repair as a short key, so
 * the statistics can group answers without depending on the language.
 */
export const REFERRAL_SOURCES = [
  'word_of_mouth',
  'social_media',
  'poster',
  'local_press',
  'website',
  'newsletter',
  'walked_past',
  'other',
] as const;
export type ReferralSource = (typeof REFERRAL_SOURCES)[number];
export const REFERRAL_SOURCE_LABELS: Record<ReferralSource, string> = {
  word_of_mouth: 'Word of mouth',
  social_media: 'Social media',
  poster: 'Poster or flyer',
  local_press: 'Local press',
  website: 'Website',
  newsletter: 'Newsletter',
  walked_past: 'Walked past',
  other: 'Other',
};

/** How hard the repairer found the repair. */
export const REPAIR_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type RepairDifficulty = (typeof REPAIR_DIFFICULTIES)[number];
export const REPAIR_DIFFICULTY_LABELS: Record<RepairDifficulty, string> = {
  easy: 'Easy to repair',
  medium: 'Medium',
  hard: 'Difficult',
};

/** The earliest plausible year of purchase, and a little slack for next year. */
export const EARLIEST_PURCHASE_YEAR = 1900;
export const MAX_PURCHASE_YEAR = new Date().getFullYear() + 1;

// `awaiting_return` means the repair is paused: the visitor is coming back
// with a part at a later session. It is an open state, not a finished one.
// `abandoned` means the visitor gave up and left before the repair finished.
export type RepairStatus =
  | 'waiting'
  | 'in_progress'
  | 'completed'
  | 'cannot_repair'
  | 'awaiting_return'
  | 'returned'
  | 'abandoned';

export type EventStatus = 'scheduled' | 'active' | 'completed' | 'cancelled';

export type ImageStage = 'check_in' | 'during_repair' | 'completed';

export interface PublicCafe {
  name: string;
  tagline: string | null;
  description: string | null;
  logoUrl: string | null;
  bannerUrl: string | null;
  websiteUrl: string | null;
  contactEmail: string | null;
  address: string | null;
  socialLinks: Record<string, string>;
  primaryColor: string | null;
  accentColor: string | null;
  headingFont: string | null;
  bodyFont: string | null;
}

export interface PublicEvent {
  id: string;
  name: string;
  description: string | null;
  date: string;
  startTime: string;
  endTime: string;
  status: EventStatus;
  venue: {
    name: string;
    address: string | null;
    postcode: string | null;
  };
}

export interface PublicSkillCategory {
  id: string;
  name: string;
  icon: string;
  colour: string;
  repairerCount: number;
}

export interface PublicRepairer {
  id: string;
  displayName: string;
  bio: string | null;
  avatarUrl: string | null;
  skills: string[];
  joinDate: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
}

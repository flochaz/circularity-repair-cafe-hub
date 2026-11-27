// =============================================================================
//  Bindings and settings
//  ---------------------------------------------------------------------------
//  The old Docker edition reads its settings from environment variables, checked
//  by zod. A Worker gets them as "bindings" instead:
//  the database, the file bucket, and plain text variables set in
//  wrangler.jsonc or in the Cloudflare dashboard.
//
//  The variable names are the same as in Docker, so the documentation for one
//  is the documentation for the other.
// =============================================================================
import { env as workerEnv } from 'cloudflare:workers';

export interface Bindings {
  /** The database. */
  DB: D1Database;
  /** Photos, branding, QR codes and cached files. */
  UPLOADS: R2Bucket;
  /** The static files of the web app. */
  ASSETS: Fetcher;

  /** Signs login tokens. Optional: the hub makes one on first run if unset. */
  SECRET_KEY?: string;
  /** Where "today" is, for session dates and reports. Defaults to Europe/London. */
  TZ?: string;
  DEMO_MODE?: string;
  /** On the public demo only: lets demo/seed.py wipe and refill it. A secret. */
  DEMO_RESET_KEY?: string;
  TELEMETRY_DISABLED?: string;
  TELEMETRY_ENDPOINT?: string;
  UPDATE_CHECK_DISABLED?: string;
  MAX_UPLOAD_SIZE_MB?: string;
  SESSION_MAX_AGE_HOURS?: string;
  REFRESH_TOKEN_DAYS?: string;
  DATA_RETENTION_DEFAULT_DAYS?: string;
  EVENT_GENERATION_MONTHS?: string;
  /** ISO 3166-1 alpha-3 country code for the ORDS export, e.g. FRA. Optional. */
  ORDS_COUNTRY?: string;
  /** The language to show: 'auto' (the browser's), 'en' or 'fr'. Optional. */
  LANGUAGE?: string;

  /**
   * Cakemail personal access token, used to add newsletter subscribers.
   * Yapla Newsletters runs on Cakemail, and its own API needs a Plus plan, so
   * this token is the direct route. Keep it secret. Optional.
   */
  CAKEMAIL_TOKEN?: string;
  /** The numeric Cakemail list id, for example 9524050. Optional. */
  CAKEMAIL_LIST_ID?: string;
  /** The Cakemail account id, when one login can see more than one. Optional. */
  CAKEMAIL_ACCOUNT_ID?: string;
}

export function bindings(): Bindings {
  return workerEnv as unknown as Bindings;
}

function flag(value: string | undefined): boolean {
  return (value ?? '').trim().toLowerCase() === 'true';
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * The same settings object as the old Docker edition's, read from the Worker's
 * variables. A getter rather than a constant, because variables can change
 * between deploys without the code changing.
 */
export const env = {
  get NODE_ENV(): 'production' {
    return 'production';
  },
  get TZ(): string {
    return bindings().TZ?.trim() || 'Europe/London';
  },
  get DEMO_MODE(): boolean {
    return flag(bindings().DEMO_MODE);
  },
  get TELEMETRY_DISABLED(): boolean {
    return flag(bindings().TELEMETRY_DISABLED);
  },
  get TELEMETRY_ENDPOINT(): string {
    return bindings().TELEMETRY_ENDPOINT?.trim() || 'https://repaircafetelemetry.bzwrd.co.uk';
  },
  get UPDATE_CHECK_DISABLED(): boolean {
    return flag(bindings().UPDATE_CHECK_DISABLED);
  },
  get MAX_UPLOAD_SIZE_MB(): number {
    return positiveInt(bindings().MAX_UPLOAD_SIZE_MB, 10);
  },
  get SESSION_MAX_AGE_HOURS(): number {
    return positiveInt(bindings().SESSION_MAX_AGE_HOURS, 4);
  },
  get REFRESH_TOKEN_DAYS(): number {
    return positiveInt(bindings().REFRESH_TOKEN_DAYS, 365);
  },
  get DATA_RETENTION_DEFAULT_DAYS(): number {
    return positiveInt(bindings().DATA_RETENTION_DEFAULT_DAYS, 365);
  },
  get EVENT_GENERATION_MONTHS(): number {
    return positiveInt(bindings().EVENT_GENERATION_MONTHS, 12);
  },
  /** The cafe's country for the ORDS export, as a 3-letter ISO code. Empty when unset. */
  get ORDS_COUNTRY(): string {
    return bindings().ORDS_COUNTRY?.trim().toUpperCase() || '';
  },
  /** The language to show. 'auto' follows the browser; otherwise 'en' or 'fr'. */
  get LANGUAGE(): string {
    const value = bindings().LANGUAGE?.trim().toLowerCase();
    return value === 'en' || value === 'fr' ? value : 'auto';
  },
  /** A Cakemail personal access token, or empty when the cafe has not set one. */
  get CAKEMAIL_TOKEN(): string {
    return bindings().CAKEMAIL_TOKEN?.trim() || '';
  },
  /** The Cakemail list to add newsletter subscribers to, or null when unset. */
  get CAKEMAIL_LIST_ID(): number | null {
    return positiveId(bindings().CAKEMAIL_LIST_ID);
  },
  /** The Cakemail account, or null to let the API choose the default. */
  get CAKEMAIL_ACCOUNT_ID(): number | null {
    return positiveId(bindings().CAKEMAIL_ACCOUNT_ID);
  },
};

/** A whole number above zero, from a setting that may be empty or malformed. */
function positiveId(value: string | undefined): number | null {
  const text = (value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

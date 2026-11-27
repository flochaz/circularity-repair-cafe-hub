// =============================================================================
//  The Cakemail connection, kept in the hub
//  ---------------------------------------------------------------------------
//  A cafe can paste its Cakemail token and list details into Settings >
//  Automations. They are stored in hub_meta, which is not part of a backup,
//  and the token is encrypted. The Worker variables are still read as a
//  fallback, so an install that set CAKEMAIL_TOKEN in Cloudflare keeps working.
//
//  The token is never sent back to the browser. The settings page only learns
//  whether one is set, and whether it came from the hub or from Cloudflare.
// =============================================================================
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { hubMeta } from '../db/schema.js';
import { env } from '../env.js';
import { signingSecret } from '../lib/auth.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';

const TOKEN_KEY = 'cakemail_token';
const LIST_KEY = 'cakemail_list_id';
const ACCOUNT_KEY = 'cakemail_account_id';
const KEYS = [TOKEN_KEY, LIST_KEY, ACCOUNT_KEY];

export type SettingSource = 'settings' | 'env' | 'none';

export interface CakemailSettings {
  token: string | null;
  listId: number | null;
  accountId: number | null;
  tokenSource: SettingSource;
  listIdSource: SettingSource;
  accountIdSource: SettingSource;
  /** True when an encrypted token is saved but cannot be decrypted. */
  tokenUnreadable: boolean;
}

export interface CakemailSettingsInput {
  /** Leave undefined to keep the current token, null or '' to clear it. */
  token?: string | null;
  /** Leave undefined to keep the current value, null to clear it. */
  listId?: number | null;
  accountId?: number | null;
}

function parseId(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function source(value: number | null, envValue: number | null): SettingSource {
  if (value !== null) return 'settings';
  return envValue !== null ? 'env' : 'none';
}

/** The effective settings, with the hub's saved values winning over Cloudflare. */
export async function readCakemailSettings(): Promise<CakemailSettings> {
  const rows = await db.select({ key: hubMeta.key, value: hubMeta.value }).from(hubMeta).where(inArray(hubMeta.key, KEYS));
  const saved = new Map(rows.map((row) => [row.key, row.value]));

  let token: string | null = env.CAKEMAIL_TOKEN || null;
  let tokenSource: SettingSource = token ? 'env' : 'none';
  let tokenUnreadable = false;
  const savedToken = saved.get(TOKEN_KEY);
  if (savedToken) {
    const plain = await decryptSecret(savedToken, await signingSecret());
    if (plain) {
      token = plain;
      tokenSource = 'settings';
    } else {
      tokenUnreadable = true;
    }
  }

  const savedList = parseId(saved.get(LIST_KEY));
  const savedAccount = parseId(saved.get(ACCOUNT_KEY));
  return {
    token,
    listId: savedList ?? env.CAKEMAIL_LIST_ID,
    accountId: savedAccount ?? env.CAKEMAIL_ACCOUNT_ID,
    tokenSource,
    listIdSource: source(savedList, env.CAKEMAIL_LIST_ID),
    accountIdSource: source(savedAccount, env.CAKEMAIL_ACCOUNT_ID),
    tokenUnreadable,
  };
}

async function put(key: string, value: string): Promise<void> {
  await db
    .insert(hubMeta)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: hubMeta.key, set: { value, updatedAt: new Date() } });
}

async function remove(key: string): Promise<void> {
  await db.delete(hubMeta).where(eq(hubMeta.key, key));
}

/** Save the connection. Only the fields that are present are changed. */
export async function saveCakemailSettings(input: CakemailSettingsInput): Promise<void> {
  if (input.token !== undefined) {
    const token = input.token?.trim() || null;
    if (token) {
      await put(TOKEN_KEY, await encryptSecret(token, await signingSecret()));
    } else {
      await remove(TOKEN_KEY);
    }
  }
  if (input.listId !== undefined) {
    if (input.listId === null) await remove(LIST_KEY);
    else await put(LIST_KEY, String(input.listId));
  }
  if (input.accountId !== undefined) {
    if (input.accountId === null) await remove(ACCOUNT_KEY);
    else await put(ACCOUNT_KEY, String(input.accountId));
  }
}

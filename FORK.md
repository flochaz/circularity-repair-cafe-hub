# Fork notes — `flochaz/circularity-repair-cafe-hub`

A fork of [Zesty0wl/circularity-repair-cafe-hub](https://github.com/Zesty0wl/circularity-repair-cafe-hub) (MIT),
run for the Repair Café of Villeneuve-Loubet (ECVL).

## Remotes

- `origin` — this fork: <https://github.com/flochaz/circularity-repair-cafe-hub>
- `upstream` — the original: <https://github.com/Zesty0wl/circularity-repair-cafe-hub>

## Changes from upstream

- `.github/workflows/deploy.yml` — deploy the main hub on push to `main`.
- `.github/workflows/deploy-lacollesurloup.yml` — deploy the second hub on
  demand. See "Hosting a second cafe" below.
- `wrangler.jsonc` — a `lacollesurloup` environment, and
  `lacollesurloup:deploy` scripts.

## Hosting a second cafe (La Colle-sur-Loup)

This fork can run a second, completely separate hub for another repair cafe,
operated on their behalf. It is **not** multi-tenant: the partner gets its own
Worker, D1 database, R2 bucket and admin login, so no data is shared.

What Cloudflare creates, and what you create:

- **Worker** — created by the first deploy. Do **not** create it by hand in the
  dashboard.
- **D1 database** — create it once with `wrangler d1 create` (below). It is not
  created by the deploy.
- **R2 bucket** — create it once with `wrangler r2 bucket create` (below), after
  enabling R2 on the account.

### Cloudflare, once

1. Use a separate Cloudflare account for La Colle-sur-Loup (recommended) or the
   same account with these separate resources.
2. Enable R2 on that account: dashboard -> **R2 Object Storage** -> get started.
3. Create a scoped API token for the account (Workers Scripts Edit, D1 Edit,
   Workers R2 Storage Edit, Account Settings Read) and note the **Account ID**.
4. Create the database and bucket, with the partner account selected:

   ```
   cd hub
   pnpm --filter @circularity/cloudflare exec wrangler d1 create repair-cafe-hub-lacollesurloup
   pnpm --filter @circularity/cloudflare exec wrangler r2 bucket create repair-cafe-hub-lacollesurloup-uploads
   ```

   Use `wrangler login` first, or prefix each command with
   `CLOUDFLARE_ACCOUNT_ID=<account id>` and set `CLOUDFLARE_API_TOKEN`.
   The first `lacollesurloup:deploy` then creates the Worker and binds these
   resources.

### GitHub, once

5. **Settings -> Environments -> `lacollesurloup`**, then add environment
   secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
   **Important:** make sure the *environment* has its own values. If this
   repository already has secrets with the same names, a job with no
   environment secrets falls back to those, and would deploy to the main hub's
   account. Add required reviewers if you want a second pair of eyes.
6. Run **Actions -> Deploy La Colle-sur-Loup -> Run workflow**. It runs the
   tests and publishes only this hub. The main hub still deploys from
   `deploy.yml` on push to `main`, so the two update independently.

### First visit and per-cafe settings

7. Open the new `workers.dev` address and complete the **fresh** setup wizard.
   Do **not** restore the main hub's backup: it carries the other cafe's users,
   branding and visitors' personal data.
8. Set **Public URL** in Settings to the address QR posters and emails should
   use: `workers.dev` at first, or the custom domain once its DNS is on the
   account.
9. Configure the per-cafe choices: branding, telemetry, data retention,
   Cakemail token/list (or leave automations off), and the repaircafe.org
   listing.

Locally, deploy with the partner's account id:

```
CLOUDFLARE_ACCOUNT_ID=<account id> pnpm lacollesurloup:deploy
```

Operational notes:

- The built-in backup zip is unencrypted and contains personal data. Store each
  cafe's backups separately and encrypted, after sessions and before updates.
- Deploy a day or two before their sessions, and take a backup first.
  Migrations apply automatically on the first request after a deploy.
- Each hub has its own telemetry identity, so the partner cafe is counted
  separately.
- Agree the hosting and data-processing terms in writing before the first real
  session: controller/processor roles, access, retention, backups, breach
  notification, and deletion on exit.

## Planned (see the ECVL planning docs)

Kept **additive** so we can keep pulling upstream releases:

- Staff-driven check-in as the default (the visitor never needs a phone).
- Low-friction volunteer sign-in (shared station device, no per-volunteer account).
- Session **card numbers** on the ticket (reusable 1–N deck, partial unique index).
- Weight at check-in; first-visit flag; exit satisfaction.
- ORDS export for the Open Repair Alliance.

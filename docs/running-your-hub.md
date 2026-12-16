# Running your hub

Once your hub is [installed](./install.md), there is very little to do. This
page covers the few things you may need: changing a setting, updating, and
finding out what went wrong.

All the commands on this page are typed in a terminal, inside the hub's
folder. If you have just opened a new terminal, move into the folder first:

```
cd circularity-repair-cafe-hub
```

## Settings

Most settings are in the hub itself, under **Settings** in the admin area.
A few belong to the hub as a whole. You set those in the Cloudflare dashboard,
and they stay when you update:

1. Go to <https://dash.cloudflare.com> and open **Workers & Pages**.
2. Open **repair-cafe-hub**, then **Settings**, then **Variables and
   Secrets**.
3. Choose **Add**, type the name and the value, and save. Choose the type
   **Text** for everything except `SECRET_KEY`, which is a **Secret**.

The change takes effect within a few seconds. You do not need to publish
again.

| Name | What it does | If you leave it out |
| --- | --- | --- |
| `TZ` | Where your cafe is, so "today", session dates and reports are right. Use a name from [this list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), such as `Europe/Dublin` or `America/Toronto`. | `Europe/London` |
| `TELEMETRY_DISABLED` | Set to `true` to rule out sharing numbers with the project, whatever an admin chooses in Settings. | `false` |
| `UPDATE_CHECK_DISABLED` | Set to `true` to stop the hub asking GitHub whether a new version is out. | `false` |
| `MAX_UPLOAD_SIZE_MB` | The largest photo, in megabytes, the hub accepts. | `10` |
| `SESSION_MAX_AGE_HOURS` | How many hours a visitor's phone remembers the item they just checked in. | `4` |
| `REFRESH_TOKEN_DAYS` | How many days someone stays signed in on a device they use. | `365` |
| `DATA_RETENTION_DEFAULT_DAYS` | How long visitors' contact details are kept, unless Settings says otherwise. | `365` |
| `EVENT_GENERATION_MONTHS` | How far ahead repeating sessions are created. | `12` |
| `SECRET_KEY` | Signs sign-in tokens. You do not need it: the hub makes its own key the first time it runs. Changing it signs everyone out. | made for you |
| `DEMO_MODE` | Only for a public try-it-out site. See [docs/demo.md](./demo.md). Never set it on a real cafe. | `false` |
| `CAKEMAIL_TOKEN` | Optional fallback for a Cakemail personal access token. Normally you paste it in **Settings > Automations**. See [Automations](#automations). | use the saved setting, or the CSV export only |
| `CAKEMAIL_LIST_ID` | Optional fallback for the number in the Yapla Newsletters address, for example `1234567` from `#/contacts?listId=1234567`. Normally set in **Settings > Automations**. | use the saved setting, or the CSV export only |
| `CAKEMAIL_ACCOUNT_ID` | Optional fallback when one Cakemail login can see more than one account. Normally set in **Settings > Automations**. | the default account |

## Automations

The **Settings > Automations** tab holds the things the hub does by itself.
Emails go through Cakemail, the service behind Yapla Newsletters. You do not
need the Yapla Plus plan for this.

### Create the Cakemail token

1. Open [Yapla Newsletters](https://communications.yapla.com) and sign in.
   If you normally arrive from the Yapla menu and do not know this password,
   use **Forgot password?** on that page once to set one.
2. In the account menu (your name or organisation, top right), open
   **Personal Access Tokens**. Some accounts group it under **Developer
   settings**.
3. Create a token named `Repair Cafe Hub` with these scopes:
   - `contacts:import` for the newsletter and bulk unsubscribes.
   - `contacts:read` for the list-health tool.
   - `campaigns:read` for recent campaigns.
   - `reports:read` for open rates and list size.
   - `emailapi:send` for volunteer invitations.
   - `emailapi:read` for checking invitation delivery status.
   - `senders:read` so the hub can list your senders.
4. Copy the token. Yapla shows it only once.
5. In the hub, open **Settings > Automations**.
6. Paste the token into **Cakemail token**. Add the **Newsletter list id**
   shown for your `Newsletter` list, and the account id only if your login can
   see more than one Cakemail account. Click **Save connection**.

Check the list name in Yapla Newsletters before you save the id. A list such as
`Yapla-FR` is synced from Yapla Contacts and is usually not the one the hub
should add new subscribers to; send to your `Newsletter` list instead.

The token is stored encrypted in the hub and is never shown again. It is not
included in a backup, so paste it again after moving a hub to a new database.
For stronger protection, set `SECRET_KEY` in Cloudflare as a Worker secret, so
the encryption key is not kept in the database. A saved token wins over the
Worker variables. You can
still set `CAKEMAIL_TOKEN`, `CAKEMAIL_LIST_ID` and `CAKEMAIL_ACCOUNT_ID` in
Cloudflare if you prefer, for example when one operator manages several hubs.
If you already made a token for the newsletter, either edit it to add the
scopes listed above, or make a new token and replace it here.

If **Personal Access Tokens** is not in the menu, or the API refuses the
token, ask `support@yapla.com` to enable API access for the newsletter
account. The Yapla Plus plan is not needed.

### Send newsletter subscribers to Yapla

Use **Settings > Automations** to choose whether ending a session sends that
session's opt-ins to Yapla. The [Newsletter page](/admin/newsletter) also has a
**Push to Yapla** button, for catching up after a failed push or before this
automation existed.

Two rules the hub keeps:

- Only people who ticked the newsletter box are sent. The ordinary repair
  contact is never used.
- Someone who unsubscribed in Yapla stays unsubscribed. The hub asks Cakemail
  not to resubscribe anybody.

If you have not set the token, the CSV export still works. Import it by hand
under **Audience > Contacts** in Yapla Newsletters.

### Make room for new subscribers

If your plan has a contact limit, set **Plan contact limit** and **Keep room
for new subscribers** in **Settings > Automations**. For a 500-contact plan and
a reserve of 30, the hub aims for 470 active contacts. This assumes the limit is
the number of contacts. If your plan limits sends per month instead, removing
contacts will not change that limit.

On the [Newsletter page](/admin/newsletter), the **Room for new subscribers**
tool shows the active count and how many places are left. It can use Cakemail's
own activity filters to find contacts who:

- were sent the selected campaign but did not open it, or
- did not open or click any email in the last 3, 6 or 12 months.

Review the list, download the CSV if you want a second opinion, and then
unsubscribe only the people you select. Unsubscribing removes them from the
list immediately, so new subscribers can take their place. Cakemail recalculates
billing at the next cycle. The tool never deletes contacts.

Open tracking is not perfect. Some people block images or use privacy
protection, and a "not opened" contact may still read the newsletter. Start
with the oldest non-openers and keep the reserve you set.

This tool needs `contacts:read`, `campaigns:read` and `reports:read` on the
Cakemail token, in addition to `contacts:import` for the unsubscribe step.

### Invite volunteers when a session is created

1. In **Settings > Automations**, click **Load senders from Cakemail** and pick
   the confirmed sender your cafe uses. If the list is empty, add and confirm a
   sender in Yapla Newsletters first.
2. Edit the subject and message. Keep `{link}` in the message: that is the
   volunteer sign-up link. The other placeholders are `{event}`, `{date}`,
   `{start}`, `{end}`, `{venue}`, `{cafe}` and `{volunteer}`.
3. Click **Send test to me**. The panel under the button says whether Cakemail
   accepted the email, its status and Cakemail id, or the reason it refused.
   If it says accepted but nothing arrives, check the spam folder and that the
   recipient is not on the Cakemail suppression list.
4. Turn on **Email active volunteers when a one-off session is created** and
   save.

When a one-off session is created, the hub opens its volunteer sign-up board,
adds the usual roles, and emails the audience you chose. If the board was
already open, the email uses the same link.

Recurring sessions created from a template do not send automatically, because
one template can create many dates at once. Open a session and click
**Invite volunteers** when you are ready. It opens a list of active volunteers:
tick the people you want, up to 40, and press **Send invites**. The same button
sends the invitation again if somebody missed it.

After sending, the session page lists each invitation under **Invitation
emails**. New emails start as **Processing**. Press **Check delivery status**
to refresh them from Cakemail. Delivered, bounced, rejected, failed, spam and
unsubscribed are shown with their Cakemail detail. The check refreshes at most
20 pending emails at a time, so press it again if more are waiting.

Three limits:

- The cafe must have a **Public URL** in **Cafe profile**. Without it there is
  no sign-up link to put in the email.
- Up to 40 volunteers receive one send. This keeps the hub inside the free
  Cloudflare request limit. For a larger team, send the rest by hand or use a
  Cakemail campaign.
- The Cakemail account must allow transactional email. If Cakemail refuses the
  send, the error on the page says which permission or sender is missing. Ask
  `support@yapla.com` if the Email API is not enabled on your plan.

## Updating

The admin area shows a line when a new version is out. Updating takes a few
minutes, and the site stays up the whole time. It is still best done a day or
two before a session, so you have time to check it.

```
git pull
pnpm install
pnpm cf:deploy
```

- `git pull` downloads the newest released version of the code.
- `pnpm install` downloads any libraries it needs.
- `pnpm cf:deploy` builds it and publishes it to Cloudflare.

Database changes apply by themselves on the first visit after the update.
Your settings in the Cloudflare dashboard are kept. Afterwards, open your site
and sign in to check all is well. **Settings**, **About** shows the version
you are now running.

To see what changed in each version, read the
[list of changes](../CHANGELOG.md).

**If `git pull` says "Your local changes would be overwritten"**, a file in the
folder was edited. To throw away those edits and take the new version, run
`git checkout -- .` and then `git pull` again. Your cafe's data is not in the
folder, so it is not affected.

### Updating from a different computer

You do not need the computer the hub was set up on. Nothing about your hub is
kept on it: your records, photos, settings and web address are all on
Cloudflare. The folder on that computer is only a copy of the code, and any
computer can download a fresh one.

So if that computer is broken, lost, or belongs to a volunteer who has moved
on, you can update from any Windows, Mac or Linux computer. A borrowed one is
fine.

**What you need**

- A computer you can install programs on.
- Access to your cafe's Cloudflare account: the email and password, or your
  own login as a member of that account. If you do not have this, see
  [If nobody can get into the Cloudflare account](#if-nobody-can-get-into-the-cloudflare-account)
  below first.

**Steps.** These match the [install guide](./install.md), which has more
detail on each.

1. **Install the tools,** if this computer does not have them yet: Git and
   Node.js 22 or newer (install guide, Step 4), then pnpm (Step 5). Open a new
   terminal afterwards.
2. **Download the hub:**

   ```
   git clone https://github.com/Zesty0wl/circularity-repair-cafe-hub.git
   cd circularity-repair-cafe-hub
   pnpm install
   ```

3. **Sign in to your cafe's Cloudflare account:**

   ```
   pnpm --filter @circularity/cloudflare exec wrangler login
   ```

   Your browser opens. Sign in **to the cafe's account**, then click
   **Allow**. To check you are in the right one:

   ```
   pnpm --filter @circularity/cloudflare exec wrangler whoami
   ```

   If it lists more than one account, see
   [Publishing without a browser](#publishing-without-a-browser) for how to
   choose with `CLOUDFLARE_ACCOUNT_ID`.
4. **Publish:**

   ```
   pnpm cf:deploy
   ```

   Do **not** add `--domain`. Your hub keeps its address. It also finds its
   existing database and photo storage by name, and keeps the settings you
   set in the dashboard, so nothing is lost or duplicated. We have tested
   this: publishing from a brand new copy updates the same hub, with all its
   data.
5. **Check it.** Open your site and sign in. **Settings**, **About** shows the
   version you are now running.
6. **On a borrowed computer, tidy up** afterwards. Sign out of Cloudflare, so
   the next person to use the computer cannot change your website, then
   delete the folder:

   ```
   pnpm --filter @circularity/cloudflare exec wrangler logout
   cd ..
   ```

   Then delete the `circularity-repair-cafe-hub` folder as you would any
   other folder.

Next time, if you use the same computer again, just run the three commands
under [Updating](#updating) inside the folder.

**If `pnpm cf:deploy` says it is creating a new database or bucket,** stop it
with Ctrl and C. It means you are signed in to a different Cloudflare
account from the one your hub is on. Run `wrangler whoami` (step 3) and sign
in to the right account.

### If nobody can get into the Cloudflare account

Your hub keeps running, and your volunteers can carry on using it. You just
cannot update it, or change its address, until someone has access again.

- **Someone else is a member of the account.** They can sign in with their own
  login, and invite you (see below).
- **You know the email address it was set up with,** but not the password.
  Use **Forgot password** on Cloudflare's login page. The reset link goes to
  that email address.
- **Nobody can sign in at all.** Contact Cloudflare's support. They will ask
  you to prove the account is yours, so it helps to have the domain's
  registration details to hand.

The best protection is to make sure two people can always get in.

**To invite someone to the account:** the person who can sign in opens the
Cloudflare dashboard, then **Manage Account**, then **Members**, and chooses
**Invite**. Enter the other person's email address and give them the
**Super Administrator** role. They get an email, create their own Cloudflare
login, and from then on sign in as themselves. Nobody has to share a
password, and you can remove a member later, for example when a volunteer
moves on.

## Backups

See [Backups and moving a hub](./backups-and-moving.md).

## What the free plan gives you

| Limit | Free plan | A busy cafe uses about |
| --- | --- | --- |
| Visits to the site | 100,000 requests a day | a few thousand on a session day |
| Database size | 5 GB | under 50 MB after years |
| Database reads and writes | 5 million reads and 100,000 writes a day | a few thousand |
| Photo storage | 10 GB | around 300 KB a photo |

Each request may also use about 10 milliseconds of Cloudflare's computing
time. Almost everything the hub does takes less. Public pages are kept for a
minute after they are drawn and handed to the next visitor, which costs almost
nothing. A few rare things take longer, such as drawing a picture for social
media the first time, and Cloudflare allows short bursts like these.

If you ever see "Error 1102" or a 503 page, a request ran out of time. Wait a
moment and try again. If it keeps happening, please tell us what you were
doing.

## Jobs that run every hour

The hub has a few small jobs: sending its numbers to the project (only if you
agreed), checking for a new version, and refreshing the list of Repair Cafés
for the map. They run in the background after someone visits the site, at
most once an hour, so the visitor never waits. A hub with no visitors runs no
jobs, which does no harm.

This means the hub needs no cron trigger, which matters because the free plan
allows only five on each account. If you have one to spare and want the jobs
to run on the hour even when nobody visits, add
`"triggers": { "crons": ["17 * * * *"] }` to `apps/cloudflare/wrangler.jsonc`.

## Seeing what the hub is doing

To watch each request as it happens, with any errors:

```
pnpm --filter @circularity/cloudflare exec wrangler tail
```

Press Ctrl and C together to stop. The Cloudflare dashboard also keeps logs:
**Workers & Pages**, **repair-cafe-hub**, **Logs**.

## Publishing without a browser

On a machine with no web browser, or from an automated job, use an API token
instead of `wrangler login`:

1. In the Cloudflare dashboard, open your profile, then **API Tokens**, then
   **Create Token**.
2. Start from the **Edit Cloudflare Workers** template. Add **D1: Edit** and
   **Workers R2 Storage: Edit**. If you publish with `--domain`, also add
   **DNS: Edit** for your domain.
3. Create the token and copy it. Cloudflare shows it only once.
4. Find your account ID: it is on the right of your account's overview page
   in the dashboard.

Then, on Mac or Linux:

```
export CLOUDFLARE_API_TOKEN=your-token
export CLOUDFLARE_ACCOUNT_ID=your-account-id
pnpm cf:deploy
```

On Windows (Command Prompt):

```
set CLOUDFLARE_API_TOKEN=your-token
set CLOUDFLARE_ACCOUNT_ID=your-account-id
pnpm cf:deploy
```

Set `CLOUDFLARE_ACCOUNT_ID` whenever your login can see more than one
Cloudflare account, so the hub goes to the right one. Keep the token secret:
anyone with it can change your website.

## If something goes wrong

- **The site shows an error page.** Wait a minute and reload. If it stays,
  run `wrangler tail` (above), reload the page, and look for a red error.
- **A page shows old information.** Public pages are kept for one minute for
  visitors who are not signed in. Signed-in staff always see the latest.
- **Someone cannot sign in.** An admin can send them a new password link from
  **Volunteers**. After ten wrong passwords in ten minutes the hub waits a
  while before it lets that person try again.
- **The domain stopped working.** Check in the Cloudflare dashboard that the
  domain is still **Active**, and that it is still listed under **Workers &
  Pages**, **repair-cafe-hub**, **Settings**, **Domains & Routes**.
- **You need to undo a mistake in the data.** See
  [Backups and moving a hub](./backups-and-moving.md), which also explains
  how to wind the database back to an earlier time.

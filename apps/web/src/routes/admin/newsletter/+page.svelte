<script lang="ts">
  import { onMount } from 'svelte';
  import { api } from '$lib/api';
  import { auth } from '$lib/stores/auth';
  import { get } from 'svelte/store';
  import { AlertCircle, CheckCircle2, Download, Loader2, Mail, RefreshCw, Send, UserMinus, Users } from 'lucide-svelte';

  interface LastPush {
    at: number;
    eventId: string | null;
    pushed: number;
    imported: number;
    errorCount: number;
  }

  interface PushResult {
    configured: boolean;
    pushed: number;
    imported: number;
    errors: Array<{ email: string; message: string }>;
  }

  interface Health {
    list: {
      activeContacts: number;
      pendingContacts: number;
      unsubscribedContacts: number;
      invalidContacts: number;
      deletedContacts: number;
      openRate: number;
      clickRate: number;
    };
    campaigns: Array<{ id: number; name: string; status: string; at: number | null }>;
    planLimit: number;
    reserve: number;
    target: number;
    room: number;
    needToRemove: number;
  }

  interface PreviewContact {
    id: number;
    email: string;
    status: string;
    subscribedOn: number | null;
  }

  interface Preview {
    mode: 'notopen' | 'notengaged';
    campaignId: number;
    months: number;
    total: number;
    sample: PreviewContact[];
    stats: {
      sent: number;
      uniqueOpens: number;
      uniqueClicks: number;
      unsubscribes: number;
      openRate: number;
    };
  }

  let since = '';
  let count: number | null = null;
  let totalCount: number | null = null;
  let lastOptInAt: number | null = null;
  let configured = false;
  let targetListId: number | null = null;
  let lastPush: LastPush | null = null;
  let busy = false;
  let pushing = false;
  let error = '';
  let pushMessage = '';
  let pushErrors: Array<{ email: string; message: string }> = [];

  // List health and making room for new subscribers.
  let health: Health | null = null;
  let healthBusy = false;
  let healthError = '';
  let selectedCampaignId: number | null = null;
  let healthMode: 'notopen' | 'notengaged' = 'notopen';
  let healthMonths = 6;
  let preview: Preview | null = null;
  let previewBusy = false;
  let previewError = '';
  let selectedEmails: string[] = [];
  let unsubBusy = false;
  let unsubMessage = '';
  let unsubErrors: Array<{ email: string; message: string }> = [];

  async function load(): Promise<void> {
    error = '';
    try {
      const q = since ? `?since=${since}` : '';
      const res = await api<{
        count: number;
        totalCount: number;
        lastOptInAt: number | null;
        configured: boolean;
        listId: number | null;
        lastPush: LastPush | null;
      }>(`/api/admin/newsletter${q}`);
      count = res.count;
      totalCount = res.totalCount;
      lastOptInAt = res.lastOptInAt;
      configured = res.configured;
      targetListId = res.listId;
      lastPush = res.lastPush;
    } catch (err) {
      error = (err as Error)?.message || 'Could not load the count';
    }
  }

  onMount(() => {
    void load();
    void loadHealth();
  });

  async function loadHealth(): Promise<void> {
    healthBusy = true;
    healthError = '';
    try {
      health = await api<Health>('/api/admin/newsletter/health');
      if (!selectedCampaignId && health.campaigns.length > 0) selectedCampaignId = health.campaigns[0]!.id;
    } catch (err: any) {
      const message = err?.message ?? 'Could not read the Cakemail list';
      // A hub without the Cakemail scopes still has the rest of the page.
      healthError = err?.status === 400 ? '' : message;
    } finally {
      healthBusy = false;
    }
  }

  async function findNonOpeners(): Promise<void> {
    if (!selectedCampaignId) return;
    previewBusy = true;
    previewError = '';
    preview = null;
    selectedEmails = [];
    unsubMessage = '';
    unsubErrors = [];
    try {
      preview = await api<Preview>(
        `/api/admin/newsletter/health/preview?campaignId=${selectedCampaignId}&mode=${healthMode}&months=${healthMonths}`,
      );
    } catch (err: any) {
      previewError = err?.message ?? 'Could not read the campaign';
    } finally {
      previewBusy = false;
    }
  }

  function toggleSelected(email: string): void {
    selectedEmails = selectedEmails.includes(email)
      ? selectedEmails.filter((item) => item !== email)
      : [...selectedEmails, email];
  }

  function selectEnough(): void {
    if (!health || !preview) return;
    const need = Math.max(0, health.needToRemove);
    const enough = preview.sample.slice(0, Math.min(need, preview.sample.length));
    selectedEmails = enough.map((contact) => contact.email);
  }

  function selectAllShown(): void {
    selectedEmails = preview?.sample.map((contact) => contact.email) ?? [];
  }

  async function unsubscribeSelected(): Promise<void> {
    if (selectedEmails.length === 0) return;
    if (!confirm(`Unsubscribe ${selectedEmails.length} ${selectedEmails.length === 1 ? 'contact' : 'contacts'}? They are removed from the Yapla list immediately and stop receiving the newsletter.`)) {
      return;
    }
    unsubBusy = true;
    unsubMessage = '';
    unsubErrors = [];
    try {
      const res = await api<{ pushed: number; imported: number; errors: Array<{ email: string; message: string }> }>(
        '/api/admin/newsletter/health/unsubscribe',
        { method: 'POST', json: { emails: selectedEmails } },
      );
      unsubErrors = res.errors.slice(0, 10);
      unsubMessage = `Cakemail unsubscribed ${res.imported} of ${res.pushed} contacts.`;
      selectedEmails = [];
      await loadHealth();
      if (selectedCampaignId) await findNonOpeners();
    } catch (err: any) {
      previewError = err?.message ?? 'Could not unsubscribe the contacts';
    } finally {
      unsubBusy = false;
    }
  }

  async function downloadCandidates(): Promise<void> {
    if (!selectedCampaignId) return;
    previewError = '';
    try {
      const token = get(auth)?.accessToken;
      const res = await fetch(
        `/api/admin/newsletter/health/export.csv?campaignId=${selectedCampaignId}&mode=${healthMode}&months=${healthMonths}`,
        {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          credentials: 'include',
        },
      );
      if (!res.ok) throw new Error('Could not export the contacts');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'newsletter-candidates.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      previewError = err?.message ?? 'Could not export the contacts';
    }
  }

  function formatDate(ms: number | null): string {
    return ms ? new Date(ms).toLocaleDateString() : '-';
  }

  async function download(): Promise<void> {
    busy = true;
    error = '';
    try {
      const token = get(auth)?.accessToken;
      const q = since ? `?since=${since}` : '';
      const res = await fetch(`/api/admin/newsletter/export.csv${q}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Could not export the CSV');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'newsletter.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      error = (err as Error)?.message || 'Could not export the CSV';
    } finally {
      busy = false;
    }
  }

  async function push(): Promise<void> {
    pushing = true;
    error = '';
    pushMessage = '';
    pushErrors = [];
    try {
      const res = await api<PushResult>('/api/admin/newsletter/sync', { method: 'POST', json: {} });
      pushErrors = res.errors.slice(0, 10);
      if (res.pushed === 0) {
        pushMessage = 'Nobody has opted in yet, so there was nothing to send.';
      } else if (res.errors.length === 0) {
        pushMessage =
          res.imported === res.pushed
            ? `Sent ${res.pushed} ${res.pushed === 1 ? 'contact' : 'contacts'} to Yapla.`
            : `Sent ${res.pushed} contacts to Yapla. Yapla accepted ${res.imported}.`;
      } else {
        pushMessage = `Sent ${res.pushed} contacts. Yapla accepted ${res.imported}, and refused ${res.errors.length}.`;
      }
      await load();
    } catch (err) {
      error = (err as Error)?.message || 'Could not send the contacts to Yapla';
    } finally {
      pushing = false;
    }
  }

  function fmt(ms: number | null): string {
    return ms ? new Date(ms).toLocaleDateString() : '-';
  }

  function fmtDateTime(ms: number): string {
    return new Date(ms).toLocaleString();
  }
</script>

<div class="mx-auto max-w-3xl p-4">
  <h1 class="flex items-center gap-2 text-2xl font-semibold"><Mail size={22} /> Newsletter</h1>
  <p class="mt-1 text-slate-600">
    People who explicitly asked for the newsletter when they brought something in to be repaired.
    Only that consent counts. The "storing my details" consent is not used here.
  </p>

  {#if error}<p class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>{/if}

  <div class="mt-5 grid gap-4 sm:grid-cols-2">
    <div class="card p-5">
      <p class="text-xs uppercase tracking-wide text-slate-500">Opted-in contacts</p>
      <p class="mt-1 text-3xl font-bold">{count ?? '-'}</p>
      <p class="mt-1 text-xs text-slate-500">
        {#if since && totalCount !== null && totalCount !== count}All opt-ins: {totalCount}. {/if}
        Last opt-in: {fmt(lastOptInAt)}
      </p>
    </div>
    <div class="card p-5">
      <label class="label" for="since">Only opt-ins since (optional)</label>
      <div class="flex gap-2">
        <input id="since" class="input" type="date" bind:value={since} on:change={load} />
        <button class="btn-ghost" type="button" on:click={load}>Apply</button>
      </div>
      <p class="mt-2 text-xs text-slate-500">Leave empty to export everyone who opted in. The push below always sends everyone.</p>
    </div>
  </div>

  <div class="card mt-4 p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 class="font-semibold">Send to Yapla</h2>
        <p class="mt-1 text-sm text-slate-600">
          Add every opted-in address to your Yapla Newsletters list. Ending a session does this
          automatically for that session's visitors. Someone who unsubscribed in Yapla is never
          added back.
        </p>
        {#if targetListId}
          <p class="mt-1 text-xs font-medium text-slate-500">Sending to Cakemail list {targetListId}.</p>
        {/if}
      </div>
      <button class="btn-primary" type="button" disabled={!configured || pushing || totalCount === 0} on:click={push}>
        {#if pushing}<Loader2 class="animate-spin" size={16} />{:else}<Send size={16} />{/if}
        Push to Yapla
      </button>
    </div>

    {#if !configured}
      <p class="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
        Not set up yet. Add a Cakemail personal access token as <code class="rounded bg-white/70 px-1">CAKEMAIL_TOKEN</code>
        and the list id as <code class="rounded bg-white/70 px-1">CAKEMAIL_LIST_ID</code> in Cloudflare. See
        <strong>Running your hub</strong> for the steps. Until then, use the CSV below.
      </p>
    {:else if lastPush}
      <p class="mt-3 text-xs text-slate-500">
        Last push: {fmtDateTime(lastPush.at)}. Yapla accepted {lastPush.imported} of {lastPush.pushed}.
        {#if lastPush.errorCount > 0}{lastPush.errorCount} refused.{/if}
      </p>
    {/if}

    {#if pushMessage}
      <p class="mt-3 flex items-start gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
        <CheckCircle2 class="mt-0.5 shrink-0" size={16} />
        <span>{pushMessage}</span>
      </p>
    {/if}
    {#if pushErrors.length > 0}
      <div class="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
        <p class="flex items-center gap-2 font-medium"><AlertCircle size={16} /> Refused by Yapla</p>
        <ul class="mt-1 list-disc space-y-0.5 pl-5">
          {#each pushErrors as row}
            <li>{row.email || 'One address'}: {row.message}</li>
          {/each}
        </ul>
        {#if pushErrors.length === 10}<p class="mt-1 text-xs">Only the first 10 are shown.</p>{/if}
      </div>
    {/if}
  </div>

  <div class="card mt-4 p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 class="flex items-center gap-2 font-semibold"><Users size={18} /> Room for new subscribers</h2>
        <p class="mt-1 text-sm text-slate-600">
          Find people who did not open the last campaign, review them, and unsubscribe only the ones you choose.
        </p>
      </div>
      <button class="btn-ghost btn-sm" type="button" on:click={loadHealth} disabled={healthBusy}>
        {#if healthBusy}<Loader2 class="animate-spin" size={14} />{:else}<RefreshCw size={14} />{/if}
        Refresh
      </button>
    </div>

    {#if healthError}
      <p class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
        {healthError}
        <span class="block text-xs">The Cakemail token needs the campaigns:read, reports:read and contacts:read scopes.</span>
      </p>
    {/if}

    {#if health}
      <div class="mt-4 grid gap-3 sm:grid-cols-4">
        <div class="rounded-lg bg-slate-50 p-3">
          <p class="text-xs uppercase tracking-wide text-slate-500">Active contacts</p>
          <p class="mt-1 text-2xl font-bold">{health.list.activeContacts}</p>
        </div>
        <div class="rounded-lg bg-slate-50 p-3">
          <p class="text-xs uppercase tracking-wide text-slate-500">Plan limit</p>
          <p class="mt-1 text-2xl font-bold">{health.planLimit}</p>
        </div>
        <div class="rounded-lg bg-slate-50 p-3">
          <p class="text-xs uppercase tracking-wide text-slate-500">Keep free</p>
          <p class="mt-1 text-2xl font-bold">{health.reserve}</p>
        </div>
        <div class="rounded-lg bg-slate-50 p-3">
          <p class="text-xs uppercase tracking-wide text-slate-500">{health.needToRemove > 0 ? 'Remove to make room' : 'Room left'}</p>
          <p class="mt-1 text-2xl font-bold {health.needToRemove > 0 ? 'text-amber-700' : 'text-emerald-700'}">
            {health.needToRemove > 0 ? health.needToRemove : health.room}
          </p>
        </div>
      </div>
      <p class="mt-2 text-xs text-slate-500">
        Unsubscribing removes a contact from the Yapla list immediately. Cakemail recalculates billing at the next cycle.
      </p>

      <div class="mt-4 grid gap-3 sm:grid-cols-2">
        <div>
          <label class="label" for="health-campaign">Campaign</label>
          <select id="health-campaign" class="input" bind:value={selectedCampaignId}>
            {#if health.campaigns.length === 0}<option value={null}>No delivered campaigns found</option>{/if}
            {#each health.campaigns as campaign}
              <option value={campaign.id}>
                {campaign.name}{campaign.at ? ` (${formatDate(campaign.at)})` : ''}
              </option>
            {/each}
          </select>
        </div>
        <div>
          <label class="label" for="health-mode">Find contacts who</label>
          <select id="health-mode" class="input" bind:value={healthMode}>
            <option value="notopen">Did not open the selected campaign</option>
            <option value="notengaged">Did not open or click in a period</option>
          </select>
        </div>
        {#if healthMode === 'notengaged'}
          <div>
            <label class="label" for="health-months">Period (months)</label>
            <input id="health-months" class="input w-32" type="number" min="1" max="24" bind:value={healthMonths} />
          </div>
        {/if}
      </div>

      <div class="mt-3 flex flex-wrap gap-2">
        <button class="btn-primary" type="button" on:click={findNonOpeners} disabled={previewBusy || !selectedCampaignId}>
          {#if previewBusy}<Loader2 class="animate-spin" size={16} />{:else}<RefreshCw size={16} />{/if}
          Find contacts
        </button>
        <button class="btn-ghost" type="button" on:click={downloadCandidates} disabled={!selectedCampaignId}>
          <Download size={16} /> Download all candidates
        </button>
      </div>

      {#if previewError}<p class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{previewError}</p>{/if}

      {#if preview}
        <div class="mt-4 rounded-lg bg-slate-50 p-3">
          <p class="text-sm text-slate-700">
            The selected campaign was sent to {preview.stats.sent} contacts and opened by {preview.stats.uniqueOpens}
            ({preview.stats.openRate}%). {preview.total} {preview.total === 1 ? 'contact matches' : 'contacts match'}.
          </p>
          <p class="mt-1 text-xs text-amber-800">
            Open tracking is not perfect. Some people block images or use privacy protection. Review the list before
            unsubscribing anyone.
          </p>

          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button class="btn-secondary btn-sm" type="button" on:click={selectEnough} disabled={health.needToRemove === 0}>
              Select enough to make room ({health.needToRemove})
            </button>
            <button class="btn-ghost btn-sm" type="button" on:click={selectAllShown}>Select all shown</button>
            <button class="btn-ghost btn-sm" type="button" on:click={() => (selectedEmails = [])}>Clear selection</button>
            <span class="text-xs text-slate-500">{selectedEmails.length} selected</span>
          </div>

          {#if preview.sample.length === 0}
            <p class="mt-3 text-sm text-slate-500">No contacts match this filter.</p>
          {:else}
            <div class="mt-3 max-h-80 overflow-auto rounded-lg border border-slate-200 bg-white">
              <table class="w-full text-sm">
                <thead class="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th class="w-10 px-3 py-2"></th>
                    <th class="px-3 py-2">Email</th>
                    <th class="px-3 py-2">Subscribed</th>
                  </tr>
                </thead>
                <tbody>
                  {#each preview.sample as contact (contact.email)}
                    <tr class="border-t border-slate-100">
                      <td class="px-3 py-1.5">
                        <input
                          type="checkbox"
                          class="h-4 w-4 rounded border-slate-300 text-brand-600"
                          checked={selectedEmails.includes(contact.email)}
                          on:change={() => toggleSelected(contact.email)}
                        />
                      </td>
                      <td class="px-3 py-1.5">{contact.email}</td>
                      <td class="px-3 py-1.5 text-slate-500">{formatDate(contact.subscribedOn)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if preview.total > preview.sample.length}
              <p class="mt-2 text-xs text-slate-500">
                Showing {preview.sample.length} of {preview.total}. Download all candidates for the full list.
              </p>
            {/if}
          {/if}

          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button class="btn-danger" type="button" on:click={unsubscribeSelected} disabled={unsubBusy || selectedEmails.length === 0}>
              {#if unsubBusy}<Loader2 class="animate-spin" size={16} />{:else}<UserMinus size={16} />{/if}
              Unsubscribe selected ({selectedEmails.length})
            </button>
            {#if unsubMessage}<span class="text-sm text-emerald-700">{unsubMessage}</span>{/if}
          </div>
          {#if unsubErrors.length > 0}
            <div class="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
              <p class="font-medium">Some contacts were not unsubscribed</p>
              <ul class="mt-1 list-disc space-y-0.5 pl-5">
                {#each unsubErrors as row}<li>{row.email}: {row.message}</li>{/each}
              </ul>
            </div>
          {/if}
        </div>
      {/if}
    {:else if healthBusy}
      <p class="mt-4 text-sm text-slate-500">Loading the Cakemail list…</p>
    {:else if !healthError}
      <p class="mt-4 text-sm text-slate-500">
        Set up the Cakemail connection in <a class="underline" href="/admin/settings">Settings > Automations</a> to use this tool.
      </p>
    {/if}
  </div>

  <div class="card mt-4 p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 class="font-semibold">Export for Yapla</h2>
        <p class="mt-1 text-sm text-slate-600">
          A CSV with exactly two columns, <code class="rounded bg-slate-100 px-1">email</code> and
          <code class="rounded bg-slate-100 px-1">Newsletter</code> = <code class="rounded bg-slate-100 px-1">yes</code>,
          ready to paste into your Newsletter list.
        </p>
      </div>
      <button class="btn-ghost" type="button" disabled={busy || count === 0} on:click={download}>
        {#if busy}<Loader2 class="animate-spin" size={16} />{:else}<Download size={16} />{/if}
        Download CSV
      </button>
    </div>
  </div>

  <div class="card mt-4 p-5 text-sm text-slate-600">
    <h2 class="font-semibold text-slate-800">How to import it by hand</h2>
    <ol class="mt-2 list-decimal space-y-1 pl-5">
      <li>In Yapla Newsletters, go to <strong>Audience → Contacts</strong>.</li>
      <li>Select your <strong>Newsletter</strong> list (left column).</li>
      <li>Click <strong>(+) → Import contacts → Existing</strong>, choose the list, continue.</li>
      <li>Choose <strong>Copy/paste from spreadsheet</strong>, and paste the CSV contents (open it in Excel/Numbers and copy both columns).</li>
      <li>Check the columns map to <code>email</code> and <code>Newsletter</code>, confirm the permission, import.</li>
    </ol>
    <p class="mt-3 text-xs text-slate-500">
      Nobody is included unless they ticked the box. If someone unsubscribes in Yapla, keep them out of
      later imports (Yapla normally keeps the unsubscribed status when the address already exists).
    </p>
  </div>
</div>

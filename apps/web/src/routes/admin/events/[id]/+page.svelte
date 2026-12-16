<script lang="ts">
  import { page } from '$app/stores';
  import { onMount } from 'svelte';
  import { api } from '$lib/api';
  import CardNumber from '$lib/components/CardNumber.svelte';
  import { goto } from '$app/navigation';
  import { Printer, Download, RotateCw, Copy, Images, Trash2, Users, Eraser, Mail, Loader2, X } from 'lucide-svelte';
  // Aliased: this page already has its own `cafe` holding the admin settings.
  import { cafe as cafeProfile } from '$lib/stores/cafe';

  $: id = $page.params.id;
  let detail: any = null;
  let venues: any[] = [];
  let users: any[] = [];
  let cafe: any = null;
  // How many photos this session has, and how many a visitor can see. Shown
  // so the "Photos" button says whether there is anything to look at.
  let photoCounts: { total: number; published: number } | null = null;

  // Choose who gets the volunteer invitation, so the 40-email send limit is
  // never spent on people who are not needed for this session.
  const MAX_INVITES = 40;
  let inviteModalOpen = false;
  let inviteSelection: string[] = [];
  let inviteSearch = '';
  let inviteBusy = false;
  let inviteError = '';
  let inviteCheckBusy = false;
  let inviteCheckMessage = '';
  let inviteCheckError = '';
  let activeInviteUsers: any[] = [];
  let filteredInviteUsers: any[] = [];

  $: activeInviteUsers = users.filter((u: any) => u.isActive && u.email);
  $: filteredInviteUsers = activeInviteUsers.filter((u: any) => {
    const q = inviteSearch.trim().toLowerCase();
    if (!q) return true;
    return `${u.displayName} ${u.email}`.toLowerCase().includes(q);
  });

  async function load() {
    [detail, venues, users, cafe] = await Promise.all([
      api(`/api/admin/events/${id}`),
      api('/api/admin/venues'),
      api('/api/admin/users'),
      api('/api/admin/settings'),
    ]);
    await loadPhotoCounts();
  }

  async function loadPhotoCounts() {
    try {
      const res = await api<{ photos: any[]; repairPhotos: any[] }>(`/api/event-gallery/${id}`);
      const all = [...(res.photos ?? []), ...(res.repairPhotos ?? [])];
      photoCounts = {
        total: all.length,
        published: all.filter((p) => p.isPublished).length,
      };
    } catch {
      photoCounts = null;
    }
  }

  onMount(load);

  let error = '';

  async function update(data: any) {
    error = '';
    try {
      await api(`/api/admin/events/${id}`, { method: 'PATCH', json: data });
      await load();
    } catch (err: any) {
      error = err?.message || 'Could not save that change';
    }
  }

  /**
   * Remove a session entirely.
   *
   * Only for one entered by mistake. A session that happened should be
   * cancelled, so the record of it survives. The server refuses to delete
   * anything with repairs against it and says so, which is the case worth
   * protecting.
   */
  async function remove() {
    const jobs = detail?.jobs?.length ?? 0;
    if (jobs > 0) {
      alert(
        `This session has ${jobs} repair${jobs === 1 ? '' : 's'} recorded against it, so it ` +
          'cannot be deleted.\n\nUse Cancel instead. That keeps the record of what happened.',
      );
      return;
    }
    const ok = confirm(
      `Delete "${detail.event.name}" on ${detail.event.date}?\n\n` +
        'Its photographs and the list of who was coming go with it. This cannot be undone.\n\n' +
        'If this session actually happened, use Cancel instead so the record survives.',
    );
    if (!ok) return;
    error = '';
    try {
      await api(`/api/admin/events/${id}`, { method: 'DELETE' });
      goto('/admin/events');
    } catch (err: any) {
      error = err?.message || 'Could not delete this session';
    }
  }

  /**
   * Delete the repairs (the items) of one session, for testing the setup again
   * from scratch. The session, its photos, pre-registrations, Linux records,
   * rota and attendance all stay.
   */
  async function clearData() {
    const jobs = detail?.jobs?.length ?? 0;
    const ok = confirm(
      `Delete all repairs for "${detail.event.name}" on ${detail.event.date}?\n\n` +
        `This permanently deletes ${jobs} repair${jobs === 1 ? '' : 's'} and their photos.\n\n` +
        'The session, pre-registrations, Linux records, session photos, rota and attendance list stay. Pre-registered items that were checked in go back to the open list. This cannot be undone.',
    );
    if (!ok) return;
    error = '';
    try {
      const res = await api<{ repairs: number; photos: number }>(`/api/admin/events/${id}/clear`, {
        method: 'POST',
        json: {},
      });
      await load();
      alert(`Deleted ${res.repairs} repair${res.repairs === 1 ? '' : 's'} and ${res.photos} photo${res.photos === 1 ? '' : 's'}.`);
    } catch (err: any) {
      error = err?.message || 'Could not clear the repairs';
    }
  }

  async function activate() {
    await api(`/api/admin/events/${id}/activate`, { method: 'POST', json: {} });
    await load();
  }
  async function complete() {
    if (!confirm('Mark event as completed?')) return;
    const res = await api<{ newsletter?: { configured: boolean; pushed: number; imported: number; errors: Array<{ message: string }> } }>(
      `/api/admin/events/${id}/complete`,
      { method: 'POST', json: {} },
    );
    await load();
    const newsletter = res.newsletter;
    if (newsletter?.configured && newsletter.pushed > 0) {
      const refused = newsletter.errors.length;
      alert(
        refused > 0
          ? `Event ended. Sent ${newsletter.pushed} newsletter contacts; Yapla accepted ${newsletter.imported} and refused ${refused}. ${newsletter.errors[0]?.message ?? ''}`
          : `Event ended. Sent ${newsletter.pushed} newsletter ${newsletter.pushed === 1 ? 'contact' : 'contacts'} to Yapla.`,
      );
    }
  }
  async function cancel() {
    if (!confirm('Cancel this event?')) return;
    await api(`/api/admin/events/${id}/cancel`, { method: 'POST', json: {} });
    await load();
  }
  function openInviteModal() {
    inviteSelection = [];
    inviteSearch = '';
    inviteError = '';
    inviteModalOpen = true;
  }
  function closeInviteModal() {
    if (inviteBusy) return;
    inviteModalOpen = false;
  }
  function toggleInvite(userId: string) {
    inviteError = '';
    if (inviteSelection.includes(userId)) {
      inviteSelection = inviteSelection.filter((value) => value !== userId);
    } else if (inviteSelection.length >= MAX_INVITES) {
      inviteError = `You can send at most ${MAX_INVITES} invitations at once.`;
    } else {
      inviteSelection = [...inviteSelection, userId];
    }
  }
  function selectAllShownInvite() {
    inviteError = '';
    inviteSelection = filteredInviteUsers.slice(0, MAX_INVITES).map((user: any) => user.id);
    if (filteredInviteUsers.length > MAX_INVITES) {
      inviteError = `Only ${MAX_INVITES} invitations can be sent at once. The first ${MAX_INVITES} shown are selected.`;
    }
  }
  async function sendInvites() {
    if (inviteSelection.length === 0) return;
    inviteBusy = true;
    inviteError = '';
    try {
      const res = await api<{
        skipped: boolean;
        recipients: number;
        sent: number;
        failed: number;
        errors: Array<{ email: string; message: string }>;
      }>(`/api/admin/events/${id}/invites`, { method: 'POST', json: { userIds: inviteSelection } });
      inviteModalOpen = false;
      await load();
      if (res.recipients === 0) {
        alert('None of the selected volunteers are active or have an email address.');
      } else if (res.failed > 0) {
        alert(`Cakemail accepted ${res.sent} of ${res.recipients} invitations. ${res.errors[0]?.message ?? 'Some emails failed.'}`);
      } else {
        alert(`Cakemail accepted ${res.sent} volunteer ${res.sent === 1 ? 'invitation' : 'invitations'}. Delivery status is shown below.`);
      }
    } catch (err: any) {
      inviteError = err?.message || 'Could not send the invitations';
    } finally {
      inviteBusy = false;
    }
  }
  async function checkInvites() {
    inviteCheckBusy = true;
    inviteCheckError = '';
    inviteCheckMessage = '';
    try {
      const res = await api<{ invitations: any[]; checked: number; pending: number; error: string | null }>(
        `/api/admin/events/${id}/invites/refresh`,
        { method: 'POST', json: {} },
      );
      detail = { ...detail, invitations: res.invitations };
      if (res.error) inviteCheckError = res.error;
      const parts = [`Checked ${res.checked} ${res.checked === 1 ? 'email' : 'emails'}.`];
      if (res.pending > 0) {
        parts.push(`${res.pending} still processing.${res.checked >= 20 ? ' Click again to check more.' : ''}`);
      } else {
        parts.push('All statuses are final.');
      }
      inviteCheckMessage = parts.join(' ');
    } catch (err: any) {
      inviteCheckError = err?.message || 'Could not check the invitation statuses';
    } finally {
      inviteCheckBusy = false;
    }
  }
  function inviteStatusLabel(status: string): string {
    switch (status) {
      case 'processing': return 'Processing';
      case 'delivered': return 'Delivered';
      case 'bounced': return 'Bounced';
      case 'rejected': return 'Rejected';
      case 'failed': return 'Failed';
      case 'error': return 'Error';
      case 'spam': return 'Spam complaint';
      case 'unsubscribed': return 'Unsubscribed';
      default: return status;
    }
  }
  function inviteStatusClass(status: string): string {
    if (status === 'delivered') return 'bg-emerald-50 text-emerald-800';
    if (status === 'processing') return 'bg-amber-50 text-amber-800';
    if (status === 'bounced') return 'bg-orange-50 text-orange-800';
    if (status === 'rejected' || status === 'failed' || status === 'error' || status === 'spam') return 'bg-rose-50 text-rose-800';
    return 'bg-slate-100 text-slate-600';
  }
  function formatWhen(value: string | number | null): string {
    if (!value) return '-';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
  }
  async function regenerate() {
    await api(`/api/admin/events/${id}/regenerate-qr`, { method: 'POST', json: {} });
    await load();
  }
  async function clone() {
    const date = prompt('New event date (YYYY-MM-DD)?');
    if (!date) return;
    const res = await api<any>(`/api/admin/events/${id}/clone`, { method: 'POST', json: { date } });
    goto(`/admin/events/${res.id}`);
  }

  async function toggleAttendance(userId: string, checked: boolean) {
    const current = detail.attending.map((a: any) => ({ userId: a.userId, confirmed: a.confirmed }));
    const filtered = current.filter((a: any) => a.userId !== userId);
    if (checked) filtered.push({ userId, confirmed: false });
    await api(`/api/admin/events/${id}/attendance`, { method: 'PUT', json: { repairers: filtered } });
    await load();
  }

  function checkInUrl(): string {
    if (!cafe?.publicUrl || !detail?.event?.checkInToken) return '';
    return `${cafe.publicUrl.replace(/\/$/, '')}/checkin/${detail.event.checkInToken}`;
  }
</script>

{#if !detail}
  <p class="text-slate-500">Loading…</p>
{:else}
  <div class="flex justify-between items-start gap-3">
    <div>
      <h1 class="text-2xl font-bold">{detail.event.name}</h1>
      <p class="text-slate-600">{detail.venue.name} · {detail.event.date} · {detail.event.startTime.slice(0,5)}–{detail.event.endTime.slice(0,5)}</p>
      <span class="badge badge-{detail.event.status} mt-2">{detail.event.status}</span>
    </div>
    <div class="flex flex-wrap gap-2 justify-end">
      {#if detail.event.status === 'scheduled'}
        <button class="btn-primary" on:click={activate}>Activate</button>
      {/if}
      {#if detail.event.status === 'active'}
        <button class="btn-danger" on:click={complete}>End event</button>
      {/if}
      {#if detail.event.status !== 'cancelled' && detail.event.status !== 'completed'}
        <button class="btn-ghost" on:click={cancel}>Cancel</button>
      {/if}
      <a class="btn-secondary" href={`/admin/events/${id}/gallery`}>
        <Images size={16} /> Photos{#if photoCounts && photoCounts.total > 0}<span class="font-normal text-slate-500"> ({photoCounts.total})</span>{/if}
      </a>
      <a class="btn-secondary" href={`/admin/events/${id}/rota`}><Users size={16} /> Sign-up</a>
      {#if detail.event.status === 'scheduled' || detail.event.status === 'active'}
        <button class="btn-secondary" on:click={openInviteModal} disabled={inviteBusy}>
          {#if inviteBusy}<Loader2 class="animate-spin" size={16} />{:else}<Mail size={16} />{/if}
          Invite volunteers
        </button>
      {/if}
      <button class="btn-secondary" on:click={clone}><Copy size={16} /> Clone</button>
      <button class="btn-danger-outline" on:click={clearData}><Eraser size={16} /> Clear repairs</button>
      <!-- Quiet, not a solid red button: deleting a session is rare and should
           not sit here looking like the obvious next step. -->
      <button class="btn-danger-outline" on:click={remove}><Trash2 size={16} /> Delete</button>
    </div>
  </div>

  {#if error}
    <p class="mt-4 rounded-lg bg-red-50 text-red-800 px-4 py-2 text-sm">{error}</p>
  {/if}

  {#if photoCounts && photoCounts.total === 0}
    <p class="mt-3 text-sm text-slate-500">
      No photos yet. Adding a few makes this session's page on the public site far more interesting.
    </p>
  {/if}

  <div class="grid md:grid-cols-2 gap-4 mt-6">
    <div class="card p-5">
      <h2 class="text-lg font-semibold">QR code</h2>
      {#if detail.event.qrCodeUrl}
        <img src={detail.event.qrCodeUrl} alt="QR Code" class="mt-3 w-48 h-48" />
        <p class="mt-2 text-xs text-slate-500 break-all">{checkInUrl()}</p>
        <div class="mt-3 flex flex-wrap gap-2">
          <a href={detail.event.qrCodeUrl} download class="btn-secondary btn-sm"><Download size={14} /> Download PNG</a>
          <a href={`/admin/events/${id}/print`} target="_blank" class="btn-secondary btn-sm"><Printer size={14} /> Print view</a>
          <button class="btn-ghost btn-sm" on:click={regenerate}><RotateCw size={14} /> Regenerate</button>
        </div>
      {:else}
        <p class="mt-3 text-sm text-slate-500">QR not yet generated</p>
        <button class="btn-secondary mt-3" on:click={regenerate}>Generate QR</button>
      {/if}
    </div>

    <!-- Everything about the session is editable here. It used to offer only
         the venue, the notes and whether it was published, so a session put in
         with the wrong date or a typo in its name could never be corrected. -->
    <div class="card p-5">
      <h2 class="text-lg font-semibold">Details</h2>
      <p class="text-xs text-slate-500 mt-1">Changes save as you go.</p>

      <div class="mt-3">
        <label class="label" for="ename">Name</label>
        <input id="ename" class="input" value={detail.event.name}
          on:blur={(e) => e.currentTarget.value !== detail.event.name && update({ name: e.currentTarget.value })} />
      </div>

      <div class="mt-3">
        <label class="label" for="edate">Date</label>
        <input id="edate" type="date" class="input" value={detail.event.date}
          on:change={(e) => update({ date: e.currentTarget.value })} />
      </div>

      <div class="mt-3 grid grid-cols-2 gap-3">
        <div>
          <label class="label" for="estart">Starts</label>
          <input id="estart" type="time" class="input" value={detail.event.startTime.slice(0, 5)}
            on:change={(e) => update({ startTime: e.currentTarget.value })} />
        </div>
        <div>
          <label class="label" for="eend">Ends</label>
          <input id="eend" type="time" class="input" value={detail.event.endTime.slice(0, 5)}
            on:change={(e) => update({ endTime: e.currentTarget.value })} />
        </div>
      </div>

      <div class="mt-3">
        <label class="label" for="vid">Venue</label>
        <select id="vid" class="input" value={detail.event.venueId} on:change={(e) => update({ venueId: e.currentTarget.value })}>
          {#each venues as v}<option value={v.id}>{v.name}</option>{/each}
        </select>
      </div>

      <div class="mt-3">
        <label class="label" for="edesc">Description</label>
        <textarea id="edesc" class="input" rows="3"
          on:blur={(e) => e.currentTarget.value !== (detail.event.description ?? '') && update({ description: e.currentTarget.value || null })}
        >{detail.event.description ?? ''}</textarea>
        <p class="mt-1 text-xs text-slate-500">Shown to visitors on the public events page.</p>
      </div>

      <label class="mt-3 flex items-center gap-2"><input type="checkbox" checked={detail.event.isPublished} on:change={(e) => update({ isPublished: e.currentTarget.checked })} /> Published on public calendar</label>

      {#if $cafeProfile?.linuxEnabled}
        <label class="mt-3 flex items-start gap-2">
          <input type="checkbox" class="mt-1" checked={detail.event.supportsLinux} on:change={(e) => update({ supportsLinux: e.currentTarget.checked })} />
          <span>
            Linux help at this session
            <span class="block text-xs text-slate-500">
              Says so on your public calendar, and lets you file Linux installs against this session.
            </span>
          </span>
        </label>
      {/if}

      <div class="mt-3">
        <label class="label" for="notes">Admin notes</label>
        <textarea id="notes" class="input" rows="3" on:blur={(e) => update({ notes: e.currentTarget.value })}>{detail.event.notes ?? ''}</textarea>
        <p class="mt-1 text-xs text-slate-500">Only visible here, never to visitors.</p>
      </div>
    </div>
  </div>

  <section class="mt-6">
    <h2 class="text-lg font-semibold mb-2">Attending repairers</h2>
    <div class="card p-4 grid sm:grid-cols-2 md:grid-cols-3 gap-2">
      {#each users.filter((u: any) => u.isActive) as u}
        {@const attending = detail.attending.find((a: any) => a.userId === u.id)}
        <label class="flex items-center gap-2">
          <input type="checkbox" checked={!!attending} on:change={(e) => toggleAttendance(u.id, e.currentTarget.checked)} />
          <span>{u.displayName}</span>
        </label>
      {/each}
    </div>
  </section>

  {#if detail.invitations && detail.invitations.length > 0}
    <section class="mt-6">
      <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-lg font-semibold">Invitation emails ({detail.invitations.length})</h2>
        <button class="btn-secondary btn-sm" type="button" on:click={checkInvites} disabled={inviteCheckBusy}>
          {#if inviteCheckBusy}<Loader2 class="animate-spin" size={14} />{:else}<RotateCw size={14} />{/if}
          Check delivery status
        </button>
      </div>
      {#if inviteCheckMessage}<p class="mb-2 text-sm text-slate-600">{inviteCheckMessage}</p>{/if}
      {#if inviteCheckError}<p class="mb-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{inviteCheckError}</p>{/if}
      <div class="card overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-slate-50 text-left text-slate-600">
            <tr>
              <th class="px-3 py-2">Volunteer</th>
              <th class="px-3 py-2">Sent</th>
              <th class="px-3 py-2">Status</th>
              <th class="px-3 py-2">Detail</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            {#each detail.invitations as invite}
              <tr>
                <td class="px-3 py-2">
                  <span class="font-medium text-slate-900">{invite.name ?? ''}</span>
                  <span class="block text-xs text-slate-500">{invite.email}</span>
                </td>
                <td class="px-3 py-2 text-slate-500">{formatWhen(invite.sentAt)}</td>
                <td class="px-3 py-2">
                  <span class="inline-flex rounded-full px-2 py-0.5 text-xs font-medium {inviteStatusClass(invite.status)}">
                    {inviteStatusLabel(invite.status)}
                  </span>
                </td>
                <td class="px-3 py-2 text-xs text-slate-500">{invite.error ?? invite.providerStatus ?? '-'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <p class="mt-2 text-xs text-slate-500">
        Statuses come from Cakemail's Email API. A new email starts as Processing. Use Check delivery status to refresh it.
      </p>
    </section>
  {/if}

  <section class="mt-6">
    <h2 class="text-lg font-semibold mb-2">Repair jobs ({detail.jobs.length})</h2>
    <div class="card overflow-x-auto">
      <table class="w-full text-sm">
        <thead class="bg-slate-50 text-left text-slate-600">
          <tr><th class="px-3 py-2">Job</th><th class="px-3 py-2">Item</th><th class="px-3 py-2">Customer</th><th class="px-3 py-2">Status</th></tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          {#each detail.jobs as j}
            <tr>
              <td class="px-3 py-2 font-mono">{j.jobNumber} <CardNumber number={j.cardNumber} /></td>
              <td class="px-3 py-2">{j.itemDescription}</td>
              <td class="px-3 py-2">{j.customerName ?? '-'}</td>
              <td class="px-3 py-2"><span class="badge badge-{j.status}">{j.status}</span></td>
            </tr>
          {:else}
            <tr><td colspan="4" class="px-3 py-4 text-center text-slate-500">No jobs yet</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  {#if inviteModalOpen}
    <div class="fixed inset-0 z-50 flex items-end justify-center sm:items-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-label="Choose volunteers to invite">
      <button type="button" class="absolute inset-0 bg-slate-900/50" aria-label="Close" on:click={closeInviteModal}></button>
      <div class="relative w-full sm:max-w-lg max-h-[90vh] bg-white rounded-t-2xl sm:rounded-2xl shadow-xl flex flex-col">
        <div class="flex items-start justify-between gap-3 p-4 border-b border-slate-200">
          <div>
            <h2 class="text-lg font-semibold">Invite volunteers</h2>
            <p class="mt-1 text-sm text-slate-600">{detail.event.name}. Choose who should receive the sign-up email.</p>
          </div>
          <button type="button" class="btn-ghost btn-sm" on:click={closeInviteModal} disabled={inviteBusy} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto">
          <input class="input" type="search" placeholder="Search by name or email" bind:value={inviteSearch} />

          <div class="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span class="text-slate-600">{inviteSelection.length} of {MAX_INVITES} selected</span>
            <div class="flex gap-2">
              <button class="btn-ghost btn-sm" type="button" on:click={selectAllShownInvite}>Select all shown</button>
              <button class="btn-ghost btn-sm" type="button" on:click={() => (inviteSelection = [])}>Clear</button>
            </div>
          </div>

          {#if activeInviteUsers.length === 0}
            <p class="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              No active volunteers with an email address were found.
            </p>
          {:else if filteredInviteUsers.length === 0}
            <p class="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">
              No volunteer matches "{inviteSearch}".
            </p>
          {:else}
            <div class="max-h-72 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100">
              {#each filteredInviteUsers as user (user.id)}
                {@const checked = inviteSelection.includes(user.id)}
                <label class="flex items-center gap-3 px-3 py-2.5 cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    class="h-4 w-4 rounded border-slate-300 text-brand-600"
                    checked={checked}
                    on:change={() => toggleInvite(user.id)}
                  />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-medium text-slate-900">{user.displayName}</span>
                    <span class="block truncate text-xs text-slate-500">{user.email}</span>
                  </span>
                  <span class="text-xs text-slate-400">
                    {user.role === 'repairer' ? 'Repairer' : user.role === 'admin' ? 'Admin' : 'Super admin'}
                  </span>
                </label>
              {/each}
            </div>
          {/if}

          {#if inviteError}<p class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{inviteError}</p>{/if}
        </div>

        <div class="flex flex-wrap items-center justify-end gap-2 p-4 border-t border-slate-200">
          <button class="btn-ghost" type="button" on:click={closeInviteModal} disabled={inviteBusy}>Cancel</button>
          <button class="btn-primary" type="button" on:click={sendInvites} disabled={inviteBusy || inviteSelection.length === 0}>
            {#if inviteBusy}<Loader2 class="animate-spin" size={16} />{:else}<Mail size={16} />{/if}
            Send invites ({inviteSelection.length})
          </button>
        </div>
      </div>
    </div>
  {/if}
{/if}

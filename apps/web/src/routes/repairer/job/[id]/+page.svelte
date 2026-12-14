<script lang="ts">
  // One repair. What it is, what is wrong, the photos, and whatever you can
  // do with it next, which depends on where it has got to:
  //
  //   waiting                Start this repair
  //   coming back for a part Carry on (the visitor is back)
  //   someone else's         Take over, after a second tap to be sure
  //   yours                  Finish: pick how it went, add notes, save
  //   finished               What happened
  //
  // While the cafe does PAT tests, an electrical item also has a PAT section.
  // "Fixed" stays greyed out until a result is chosen, and a failed item
  // cannot be marked as fixed. The server checks the same rules.
  //
  // Finishing used to be a drop-down and a pop-up to confirm. It is now three
  // big buttons, which is easier with greasy fingers and shows every choice.
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { api } from '$lib/api';
  import { auth } from '$lib/stores/auth';
  import { cafe } from '$lib/stores/cafe';
  import CameraCapture from '$lib/components/CameraCapture.svelte';
  import PatBadge from '$lib/components/PatBadge.svelte';
  import CardNumber from '$lib/components/CardNumber.svelte';
  import { clockTime, firstName, minutesBetween, statusLabel, formatDuration } from '$lib/staff/queue';
  import {
    EARLIEST_PURCHASE_YEAR,
    MAX_PURCHASE_YEAR,
    PAT_RESULTS,
    REFERRAL_SOURCES,
    REFERRAL_SOURCE_LABELS,
    REPAIR_DIFFICULTIES,
    REPAIR_DIFFICULTY_LABELS,
    type PatResult,
    type RepairDifficulty,
  } from '@circularity/shared';
  import { ArrowLeft, Camera as CameraIcon, CheckCircle2, ChevronDown, NotebookPen, Package, Pencil, RotateCcw, User, UserX, XCircle, Zap } from 'lucide-svelte';
  import { t, tNow } from '$lib/i18n';

  $: id = $page.params.id;

  interface JobDetail {
    job: any;
    category: any;
    event: any;
    venue: any;
    repairer: any;
    repairer2: any;
    images: Array<{ id: string; filePath: string; stage: string; caption: string | null; createdAt: string }>;
    /** Null while the cafe does not do PAT tests. */
    pat: {
      needed: boolean;
      itemIsElectrical: boolean | null;
      categoryIsElectrical: boolean;
      result: PatResult | null;
      testedAt: string | null;
      testedByName: string | null;
      notes: string | null;
    } | null;
    /** Set when the visitor pre-registered the item before the session. */
    preRegistration: { researchNotes: string | null; repairerName: string | null; createdAt: string } | null;
    /** The earlier job this item came back from, when it was paused for a part. */
    previousJob: {
      id: string;
      jobNumber: string;
      status: string;
      outcomeNotes: string | null;
      itemDescription: string;
      createdAt: string;
      eventName: string;
      eventDate: string;
    } | null;
    /** The later job this item was carried into, for the original record. */
    followUpJob: {
      id: string;
      jobNumber: string;
      status: string;
      createdAt: string;
      eventName: string;
      eventDate: string;
    } | null;
  }

  type Outcome = 'completed' | 'cannot_repair' | 'awaiting_return' | 'abandoned';

  let detail: JobDetail | null = null;
  let loadError = '';
  let outcome: Outcome | null = null;
  let outcomeNotes = '';
  let partsUsed = '';
  /** The repairer's verdict on how hard it was. Empty means not answered. */
  let repairDifficulty: '' | RepairDifficulty = '';
  let savings: number | string = '';
  /** What kind of thing it is, which is what the carbon figure comes from. */
  let co2FactorId: string | null = null;
  let factors: Array<{ id: string; label: string; category: string; co2eKg: number | null }> = [];
  let displacementRate = 0.5;
  let showCarbon = false;
  let busy = false;
  let error = '';
  let showCamera = false;
  let cameraStage: 'during_repair' | 'completed' = 'during_repair';
  let confirmRelease = false;
  /** The visitor's verdict at the exit, if they gave one. */
  let satisfaction: '' | 'satisfied' | 'not_satisfied' = '';
  let satisfactionComment = '';
  let savingFeedback = false;
  /** Whether the numbered card has been handed back at the exit. */
  let cardReturned = false;
  let savingCardReturn = false;
  /** Money given at the exit, as typed. */
  let donationInput: string | number = '';
  let savingDonation = false;
  let donationError = '';
  /** The PAT result chosen on this page, saved with the repair. */
  let patChoice: PatResult | null = null;
  let patNotes = '';
  let changingPat = false;
  /** The team members a repair can be put in the name of. */
  let volunteers: Array<{ id: string; displayName: string; role: string }> = [];
  /** The person picked in the repairer drop-down. */
  let assignId = '';
  /** An optional second volunteer on the same item. */
  let assign2Id = '';
  let assigning = false;

  // Correcting the details recorded at registration, whatever the status.
  let editing = false;
  let editBusy = false;
  let editError = '';
  let editCategories: Array<{ id: string; name: string }> = [];
  let edit = {
    itemDescription: '',
    itemBrand: '',
    itemCategoryId: '',
    faultDescription: '',
    customerName: '',
    customerContact: '',
    customerEmail: '',
    customerPostalCode: '',
    customerCity: '',
    referralSource: '',
    purchaseYear: '' as string | number,
    repairDifficulty: '',
    cardNumber: '' as string | number,
    weightKg: '' as string | number,
    firstVisit: '' as '' | 'yes' | 'no',
  };

  $: myId = $auth?.user.id ?? null;
  $: status = detail?.job.status as string | undefined;
  $: isMine = !!detail && (detail.job.repairerId === myId || detail.job.repairer2Id === myId) && status === 'in_progress';
  // The second place only makes sense next to a first one, and never the same person.
  $: if (!assignId) assign2Id = '';
  $: if (assignId && assign2Id === assignId) assign2Id = '';
  $: repairerNames = detail
    ? [
        detail.job.repairerId ? (detail.job.repairerId === myId ? $t('You') : detail.repairer?.displayName) : null,
        detail.job.repairer2Id ? (detail.job.repairer2Id === myId ? $t('You') : detail.repairer2?.displayName) : null,
      ].filter(Boolean) as string[]
    : [];
  $: isFinished = status === 'completed' || status === 'cannot_repair' || status === 'returned' || status === 'abandoned';
  $: pat = detail?.pat ?? null;
  $: patNeeded = pat?.needed === true;
  // The result that will count: one chosen now, or one recorded earlier.
  $: patEffective = patChoice ?? (changingPat ? null : pat?.result ?? null);
  $: patBlocksFix = outcome === 'completed' && patNeeded && (!patEffective || patEffective === 'fail');
  // Keep the job's own category in the picker even if the cafe has since
  // hidden that category, so opening the form cannot silently clear it.
  $: editCategoryOptions = (() => {
    const current = detail?.category;
    return current && !editCategories.some((c) => c.id === current.id)
      ? [...editCategories, current].sort((a, b) => a.name.localeCompare(b.name))
      : editCategories;
  })();

  /** A session date, stored as YYYY-MM-DD, in the reader's language. */
  function prettyDay(iso: string | null | undefined): string {
    if (!iso) return '';
    return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  async function load() {
    try {
      detail = await api<JobDetail>(`/api/repairer/jobs/${id}`);
      loadError = '';
      if (detail.job.outcomeNotes) outcomeNotes = detail.job.outcomeNotes;
      if (detail.job.partsUsed) partsUsed = detail.job.partsUsed;
      repairDifficulty = detail.job.repairDifficulty ?? '';
      if (detail.job.environmentalSavingKg) savings = detail.job.environmentalSavingKg;
      co2FactorId = detail.job.co2FactorId ?? null;
      assignId = detail.job.repairerId ?? '';
      assign2Id = detail.job.repairer2Id ?? '';
      satisfaction = detail.job.satisfaction ?? '';
      cardReturned = detail.job.cardReturnedAt != null;
      donationInput = detail.job.donationAmount != null ? Number(detail.job.donationAmount).toFixed(2) : '';
      if (detail.job.satisfactionComment) satisfactionComment = detail.job.satisfactionComment;
    } catch (err: any) {
      loadError =
        err?.status === 404
          ? tNow('We could not find this repair. It may have been removed.')
          : err?.message ?? tNow('Could not load this repair');
    }
  }

  /** Grouped for the drop-down, so a long list is still easy to scan. */
  $: factorGroups = Array.from(
    factors.reduce((map, f) => {
      const list = map.get(f.category) ?? [];
      list.push(f);
      map.set(f.category, list);
      return map;
    }, new Map<string, typeof factors>()),
  ).map(([name, types]) => ({ name, types }));

  $: chosenFactor = factors.find((f) => f.id === co2FactorId) ?? null;
  $: estimate = chosenFactor?.co2eKg ? Math.round(chosenFactor.co2eKg * displacementRate * 10) / 10 : null;

  onMount(async () => {
    await load();
    try {
      volunteers = await api<typeof volunteers>('/api/repairer/volunteers');
    } catch {
      /* the drop-down just stays empty */
    }
    try {
      editCategories = await api<Array<{ id: string; name: string }>>('/api/public/skill-categories', { autoRefresh: false });
    } catch {
      /* the category picker just keeps the job's own category */
    }
    try {
      const res = await fetch('/api/public/co2-factors');
      if (!res.ok) return;
      const body = (await res.json()) as { enabled: boolean; displacementRate: number; factors: typeof factors };
      if (!body.enabled) return;
      factors = body.factors;
      displacementRate = body.displacementRate;
    } catch {
      /* the picker just stays empty */
    }
  });

  async function claim() {
    busy = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/accept`, { method: 'PATCH', json: {} });
      await load();
    } catch (err: any) {
      error = err?.message ?? tNow('Could not start this repair');
    } finally {
      busy = false;
    }
  }

  /** Put the repair in someone else's name, or back in the queue. */
  async function assignRepairer() {
    assigning = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/assign`, {
        method: 'PATCH',
        json: { repairerId: assignId || null, repairer2Id: assign2Id || null },
      });
      await load();
    } catch (err: any) {
      error = err?.message ?? tNow('Could not assign this repair');
    } finally {
      assigning = false;
    }
  }

  /** Open the form that corrects the record made at check-in. */
  function startEdit() {
    if (!detail) return;
    edit = {
      itemDescription: detail.job.itemDescription ?? '',
      itemBrand: detail.job.itemBrand ?? '',
      itemCategoryId: detail.job.itemCategoryId ?? '',
      faultDescription: detail.job.faultDescription ?? '',
      customerName: detail.job.customerName ?? '',
      customerContact: detail.job.customerContact ?? '',
      customerEmail: detail.job.customerEmail ?? '',
      customerPostalCode: detail.job.customerPostalCode ?? '',
      customerCity: detail.job.customerCity ?? '',
      referralSource: detail.job.referralSource ?? '',
      purchaseYear: detail.job.purchaseYear ?? '',
      repairDifficulty: detail.job.repairDifficulty ?? '',
      cardNumber: detail.job.cardNumber ?? '',
      weightKg: detail.job.weightKg ?? '',
      firstVisit: detail.job.isFirstVisit === true ? 'yes' : detail.job.isFirstVisit === false ? 'no' : '',
    };
    editError = '';
    editing = true;
  }

  function cancelEdit() {
    editing = false;
    editError = '';
  }

  async function saveEdit() {
    editError = '';
    if (!edit.itemDescription.trim()) {
      editError = tNow('Please describe the item');
      return;
    }
    if (!edit.faultDescription.trim()) {
      editError = tNow("Please describe what's wrong with it");
      return;
    }
    const email = edit.customerEmail.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      editError = tNow('Please check the email address');
      return;
    }
    const rawCard = edit.cardNumber;
    const cardNumber = rawCard === '' || rawCard === null || rawCard === undefined ? null : Number(rawCard);
    if (cardNumber !== null && (!Number.isInteger(cardNumber) || cardNumber < 1 || cardNumber > 999)) {
      editError = tNow('Card numbers run from 1 to 999');
      return;
    }
    const rawWeight = edit.weightKg;
    const weightKg =
      rawWeight === '' || rawWeight === null || rawWeight === undefined
        ? null
        : Number(String(rawWeight).replace(',', '.'));
    if (weightKg !== null && (!Number.isFinite(weightKg) || weightKg < 0)) {
      editError = tNow('Please check the weight');
      return;
    }
    const rawYear = edit.purchaseYear;
    const purchaseYear =
      rawYear === '' || rawYear === null || rawYear === undefined ? null : Number(rawYear);
    if (
      purchaseYear !== null &&
      (!Number.isInteger(purchaseYear) || purchaseYear < EARLIEST_PURCHASE_YEAR || purchaseYear > MAX_PURCHASE_YEAR)
    ) {
      editError = tNow('Please check the year of purchase');
      return;
    }
    editBusy = true;
    try {
      await api(`/api/repairer/jobs/${id}`, {
        method: 'PATCH',
        json: {
          itemDescription: edit.itemDescription.trim(),
          itemBrand: edit.itemBrand.trim() || null,
          itemCategoryId: edit.itemCategoryId || null,
          faultDescription: edit.faultDescription.trim(),
          customerName: edit.customerName.trim() || null,
          customerContact: edit.customerContact.trim() || null,
          customerEmail: email || null,
          customerPostalCode: edit.customerPostalCode.trim() || null,
          customerCity: edit.customerCity.trim() || null,
          referralSource: edit.referralSource || null,
          purchaseYear,
          repairDifficulty: edit.repairDifficulty || null,
          cardNumber,
          weightKg,
          isFirstVisit: edit.firstVisit === 'yes' ? true : edit.firstVisit === 'no' ? false : null,
        },
      });
      await load();
      editing = false;
    } catch (err: any) {
      editError = err?.message ?? tNow('Could not save those changes');
    } finally {
      editBusy = false;
    }
  }

  async function finish() {
    if (!outcome) {
      error = tNow('Choose how it went first.');
      return;
    }
    busy = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/complete`, {
        method: 'PATCH',
        json: {
          outcome,
          outcomeNotes: outcomeNotes.trim() || null,
          partsUsed: partsUsed.trim() || null,
          environmentalSavingKg: savings === '' || savings === null ? null : Number(savings),
          co2FactorId,
          repairDifficulty: repairDifficulty || null,
          pat: patNeeded && patChoice ? { result: patChoice, notes: patNotes.trim() || null } : undefined,
        },
      });
      goto(`/repairer?done=${encodeURIComponent(detail?.job.jobNumber ?? '')}&outcome=${outcome}`);
    } catch (err: any) {
      error = err?.message ?? tNow('Could not save this repair');
    } finally {
      busy = false;
    }
  }

  /** The visitor gave up and left. Works while waiting or paused too. */
  async function abandon() {
    if (!confirm(tNow('Mark this repair as left / given up?'))) return;
    busy = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/complete`, { method: 'PATCH', json: { outcome: 'abandoned' } });
      goto(`/repairer?done=${encodeURIComponent(detail?.job.jobNumber ?? '')}&outcome=abandoned`);
    } catch (err: any) {
      error = err?.message ?? tNow('Could not save this repair');
    } finally {
      busy = false;
    }
  }

  // Say whether this one item is electrical, whatever its category says.
  async function setElectrical(value: boolean) {
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/electrical`, { method: 'PATCH', json: { isElectrical: value } });
      await load();
    } catch (err: any) {
      error = err?.message ?? 'Could not save that change';
    }
  }

  async function release() {
    busy = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/release`, { method: 'PATCH', json: {} });
      goto('/repairer');
    } catch (err: any) {
      error = err?.message ?? tNow('Could not put this back in the queue');
    } finally {
      busy = false;
    }
  }

  /** The visitor's verdict, recorded at the exit. */
  async function saveFeedback(value: 'satisfied' | 'not_satisfied' | '') {
    savingFeedback = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/feedback`, {
        method: 'PATCH',
        json: { satisfaction: value || null, satisfactionComment: satisfactionComment.trim() || null },
      });
      await load();
    } catch (err: any) {
      error = err?.message ?? tNow('Could not save the answer');
    } finally {
      savingFeedback = false;
    }
  }

  /** The visitor handed the numbered card back at the exit. */
  async function setCardReturned(returned: boolean) {
    if (!detail?.job.cardNumber) return;
    savingCardReturn = true;
    error = '';
    try {
      await api(`/api/repairer/jobs/${id}/card-return`, {
        method: 'PATCH',
        json: { returned },
      });
      await load();
    } catch (err: any) {
      error = err?.message ?? tNow('Could not save the card');
      await load();
    } finally {
      savingCardReturn = false;
    }
  }

  /** Money the visitor gives at the exit. */
  async function saveDonation() {
    donationError = '';
    const amount = donationInput === '' || donationInput === null ? null : Number(donationInput);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 10000)) {
      donationError = tNow('Please check the donation amount');
      return;
    }
    savingDonation = true;
    try {
      await api(`/api/repairer/jobs/${id}/donation`, {
        method: 'PATCH',
        json: { amount },
      });
      await load();
    } catch (err: any) {
      donationError = err?.message ?? tNow('Could not save the donation');
    } finally {
      savingDonation = false;
    }
  }

  async function onCapture(e: CustomEvent<{ blob: Blob; previewUrl: string }>) {
    const fd = new FormData();
    fd.append('image', e.detail.blob, 'photo.jpg');
    try {
      await api(`/api/repairer/jobs/${id}/image?stage=${cameraStage}`, { method: 'POST', formData: fd });
      showCamera = false;
      await load();
    } catch (err: any) {
      error = err?.message ?? tNow('Could not upload the photo');
    }
  }

  const OUTCOMES: Array<{ value: Outcome; label: string; hint: string; icon: typeof CheckCircle2; tone: string }> = [
    { value: 'completed', label: 'Fixed', hint: 'It works again', icon: CheckCircle2, tone: 'emerald' },
    { value: 'cannot_repair', label: 'Could not fix', hint: 'Say why in the notes', icon: XCircle, tone: 'rose' },
    { value: 'awaiting_return', label: 'Coming back', hint: 'They will bring a part', icon: Package, tone: 'violet' },
    { value: 'abandoned', label: 'Left / gave up', hint: 'They left before it was finished', icon: UserX, tone: 'slate' },
  ];

  const TONE: Record<string, string> = {
    emerald: 'ring-emerald-500 bg-emerald-50 text-emerald-900',
    rose: 'ring-rose-500 bg-rose-50 text-rose-900',
    violet: 'ring-violet-500 bg-violet-50 text-violet-900',
    slate: 'ring-slate-500 bg-slate-100 text-slate-900',
  };
</script>

<svelte:head><title>{detail?.job.itemDescription ?? $t('Repair')}</title></svelte:head>

<a href="/repairer" class="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 mb-3"><ArrowLeft size={16} /> {$t('Repair queue')}</a>

{#if loadError}
  <div class="card p-6 max-w-lg">
    <h1 class="text-xl font-semibold">{$t('Something went wrong')}</h1>
    <p class="mt-2 text-slate-600">{loadError}</p>
    <div class="mt-4 flex gap-2">
      <button class="btn-secondary" on:click={load}>{$t('Try again')}</button>
      <a href="/repairer" class="btn-primary">{$t('Back to the queue')}</a>
    </div>
  </div>
{:else if !detail}
  <p class="text-slate-500">{$t('Loading…')}</p>
{:else}
  <div class="grid lg:grid-cols-5 gap-4 items-start">
    <!-- ── What it is ──────────────────────────────────────────────── -->
    <div class="lg:col-span-3 space-y-4">
      <header class="card p-5">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <p class="text-xs text-slate-500 font-mono">{detail.job.jobNumber}</p>
              <CardNumber number={detail.job.cardNumber} />
            </div>
            <h1 class="text-2xl font-bold leading-tight mt-0.5">{detail.job.itemDescription}</h1>
            <p class="text-slate-600 text-sm mt-1">
              {#if detail.category?.name}<span class="font-medium" style="color: {detail.category.colour}">{detail.category.name}</span>{/if}
              {#if detail.job.itemBrand}{detail.category?.name ? ' · ' : ''}{detail.job.itemBrand}{/if}
            </p>
            {#if detail.job.purchaseYear}
              <p class="text-slate-500 text-sm mt-0.5">{$t('Bought around {year}', { year: detail.job.purchaseYear })}</p>
            {/if}
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <span class="badge badge-{detail.job.status}">{statusLabel(detail.job.status)}</span>
            {#if pat}<PatBadge needed={pat.needed} result={pat.result} />{/if}
            {#if !editing}
              <button type="button" class="btn-secondary btn-sm mt-1" on:click={startEdit}><Pencil size={14} /> {$t('Edit details')}</button>
            {/if}
          </div>
        </div>
        <dl class="mt-4 grid sm:grid-cols-2 gap-3 text-sm">
          <div class="flex gap-2 items-start">
            <User size={16} class="text-slate-400 mt-0.5 shrink-0" />
            <div>
              <dt class="text-slate-500">{$t('Visitor')}</dt>
              <dd class="text-slate-900">{detail.job.customerName ?? $t('Not given')}{#if detail.job.customerContact}<span class="block text-slate-600">{detail.job.customerContact}</span>{/if}{#if detail.job.customerEmail}<span class="block text-slate-600">{detail.job.customerEmail}</span>{/if}{#if detail.job.customerPostalCode || detail.job.customerCity}<span class="block text-slate-600">{[detail.job.customerPostalCode, detail.job.customerCity].filter(Boolean).join(' ')}</span>{/if}</dd>
            </div>
          </div>
          <div>
            <dt class="text-slate-500">{$t('Checked in')}</dt>
            <dd class="text-slate-900">{clockTime(detail.job.createdAt)} · {$t('waited {duration}', { duration: formatDuration(minutesBetween(detail.job.createdAt, detail.job.acceptedAt ? new Date(detail.job.acceptedAt).getTime() : Date.now())) })}</dd>
          </div>
          {#if repairerNames.length > 0}
            <div>
              <dt class="text-slate-500">{isFinished ? $t('Repaired by') : $t('Repairer')}</dt>
              <dd class="text-slate-900">{repairerNames.join(' & ')}</dd>
            </div>
          {/if}
        </dl>
      </header>

      {#if detail.previousJob}
        <section class="card p-5 ring-1 ring-violet-200">
          <h2 class="font-semibold flex items-center gap-2">
            <RotateCcw size={18} class="text-violet-700" />
            {$t('Returning from a previous session')}
          </h2>
          <p class="mt-1 text-sm text-slate-600">
            {$t('This item was paused in job')}
            <a class="font-semibold underline" href={`/repairer/job/${detail.previousJob.id}`}>{detail.previousJob.jobNumber}</a>
            · {detail.previousJob.eventName} · {prettyDay(detail.previousJob.eventDate)}
          </p>
          {#if detail.previousJob.outcomeNotes}
            <p class="mt-2 text-sm text-slate-800 whitespace-pre-line">
              <span class="font-medium">{$t('Part needed:')}</span> {detail.previousJob.outcomeNotes}
            </p>
          {/if}
        </section>
      {/if}

      {#if detail.followUpJob}
        <section class="card p-5">
          <h2 class="font-semibold flex items-center gap-2">
            <RotateCcw size={18} class="text-slate-500" />
            {$t('Carried forward')}
          </h2>
          <p class="mt-1 text-sm text-slate-600">
            {$t('This item came back in job')}
            <a class="font-semibold underline" href={`/repairer/job/${detail.followUpJob.id}`}>{detail.followUpJob.jobNumber}</a>
            · {detail.followUpJob.eventName} · {prettyDay(detail.followUpJob.eventDate)}
          </p>
          <p class="mt-2"><span class="badge badge-{detail.followUpJob.status}">{statusLabel(detail.followUpJob.status)}</span></p>
        </section>
      {/if}

      {#if editing}
        <form class="card p-5 space-y-4" on:submit|preventDefault={saveEdit}>
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-semibold">{$t('Edit details')}</h2>
            <button type="button" class="btn-ghost btn-sm" disabled={editBusy} on:click={cancelEdit}>{$t('Cancel')}</button>
          </div>
          <div class="grid sm:grid-cols-2 gap-3">
            <div class="sm:col-span-2">
              <label class="label" for="edit-item">{$t('Item description')}</label>
              <input id="edit-item" class="input" maxlength="200" bind:value={edit.itemDescription} />
            </div>
            <div>
              <label class="label" for="edit-brand">{$t('Brand')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
              <input id="edit-brand" class="input" maxlength="100" bind:value={edit.itemBrand} />
            </div>
            <div>
              <label class="label" for="edit-year">{$t('Approximate year of purchase')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
              <input
                id="edit-year"
                class="input"
                type="number"
                inputmode="numeric"
                min={EARLIEST_PURCHASE_YEAR}
                max={MAX_PURCHASE_YEAR}
                placeholder={$t('e.g. 2015')}
                bind:value={edit.purchaseYear}
              />
            </div>
            <div>
              <label class="label" for="edit-cat">{$t('Category')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
              <select id="edit-cat" class="input" bind:value={edit.itemCategoryId}>
                <option value="">{$t('No category')}</option>
                {#each editCategoryOptions as c (c.id)}<option value={c.id}>{$t(c.name)}</option>{/each}
              </select>
            </div>
            <div>
              <label class="label" for="edit-diff">{$t('Difficulty of repair')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
              <select id="edit-diff" class="input" bind:value={edit.repairDifficulty}>
                <option value="">{$t('Not answered')}</option>
                {#each REPAIR_DIFFICULTIES as d}
                  <option value={d}>{$t(REPAIR_DIFFICULTY_LABELS[d])}</option>
                {/each}
              </select>
            </div>
          </div>
          <div>
            <label class="label" for="edit-fault">{$t("What's wrong with it?")}</label>
            <textarea id="edit-fault" class="input" rows="3" maxlength="500" bind:value={edit.faultDescription}></textarea>
          </div>
          <fieldset class="border-t border-slate-200 pt-4">
            <legend class="text-sm font-semibold text-slate-700">{$t('Visitor')}</legend>
            <div class="mt-3 grid sm:grid-cols-2 gap-3">
              <div>
                <label class="label" for="edit-name">{$t('Visitor name')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <input id="edit-name" class="input" maxlength="100" bind:value={edit.customerName} />
              </div>
              <div>
                <label class="label" for="edit-phone">{$t('Phone number')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <input id="edit-phone" class="input" type="tel" maxlength="100" bind:value={edit.customerContact} />
              </div>
              <div>
                <label class="label" for="edit-email">{$t('Email address')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <input id="edit-email" class="input" type="email" maxlength="200" bind:value={edit.customerEmail} />
              </div>
              <div>
                <label class="label" for="edit-postal">{$t('Postal code')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <input id="edit-postal" class="input" maxlength="20" bind:value={edit.customerPostalCode} />
              </div>
              <div>
                <label class="label" for="edit-city">{$t('City')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <input id="edit-city" class="input" maxlength="100" bind:value={edit.customerCity} />
              </div>
              <div class="sm:col-span-2">
                <label class="label" for="edit-referral">{$t('How did you hear about us?')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                <select id="edit-referral" class="input" bind:value={edit.referralSource}>
                  <option value="">{$t('Choose an answer')}</option>
                  {#each REFERRAL_SOURCES as source}
                    <option value={source}>{$t(REFERRAL_SOURCE_LABELS[source])}</option>
                  {/each}
                </select>
              </div>
              {#if $cafe?.cardNumbersEnabled || (edit.cardNumber !== '' && edit.cardNumber !== null)}
                <div>
                  <label class="label" for="edit-card">{$t('Card number')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                  <input id="edit-card" class="input" type="number" min="1" max="999" placeholder={$t('No card')} bind:value={edit.cardNumber} />
                </div>
              {/if}
              {#if $cafe?.weighItemsEnabled || (edit.weightKg !== '' && edit.weightKg !== null)}
                <div>
                  <label class="label" for="edit-weight">{$t('Weight in kg')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
                  <input id="edit-weight" class="input" type="number" min="0" step="0.001" bind:value={edit.weightKg} />
                </div>
              {/if}
              {#if $cafe?.askFirstVisitEnabled || edit.firstVisit !== ''}
                <div>
                  <label class="label" for="edit-first">{$t('First visit?')}</label>
                  <select id="edit-first" class="input" bind:value={edit.firstVisit}>
                    <option value="">{$t('Not answered')}</option>
                    <option value="yes">{$t('Yes')}</option>
                    <option value="no">{$t('No')}</option>
                  </select>
                </div>
              {/if}
            </div>
          </fieldset>
          {#if editError}<p class="text-sm text-rose-700">{editError}</p>{/if}
          <div class="flex justify-end gap-2">
            <button type="button" class="btn-ghost" disabled={editBusy} on:click={cancelEdit}>{$t('Cancel')}</button>
            <button type="submit" class="btn-primary" disabled={editBusy}>{editBusy ? $t('Saving…') : $t('Save changes')}</button>
          </div>
        </form>
      {:else}
        <section class="card p-5">
          <h2 class="font-semibold">{$t('What is wrong')}</h2>
          <p class="mt-2 text-slate-700 whitespace-pre-line">{detail.job.faultDescription}</p>
        </section>
      {/if}

      {#if detail.preRegistration?.researchNotes}
        <section class="card p-5">
          <h2 class="font-semibold flex items-center gap-2"><NotebookPen size={18} class="text-slate-500" /> Notes from before the session</h2>
          <p class="mt-1 text-xs text-slate-500">The visitor pre-registered this item.{detail.preRegistration.repairerName ? ` ${detail.preRegistration.repairerName} looked into it.` : ''}</p>
          <p class="mt-2 text-slate-700 whitespace-pre-line">{detail.preRegistration.researchNotes}</p>
        </section>
      {/if}

      <section class="card p-5">
        <div class="flex justify-between items-center gap-2">
          <h2 class="font-semibold">{$t('Photos')}</h2>
          {#if status === 'in_progress' && !showCamera}
            <button class="btn-secondary btn-sm" on:click={() => { cameraStage = 'during_repair'; showCamera = true; }}><CameraIcon size={16} /> {$t('Add a photo')}</button>
          {/if}
        </div>
        {#if detail.images.length === 0}
          <p class="mt-2 text-slate-500 text-sm">{$t('No photos yet.')}</p>
        {:else}
          <div class="mt-3 grid grid-cols-3 sm:grid-cols-4 gap-2">
            {#each detail.images as img}
              <a href={`/uploads/${img.filePath}`} target="_blank" rel="noopener" class="block">
                <img src={`/uploads/${img.filePath}`} alt={img.stage.replace('_', ' ')} class="w-full aspect-square object-cover rounded-xl ring-1 ring-slate-200" />
              </a>
            {/each}
          </div>
        {/if}
        {#if showCamera && status === 'in_progress'}
          <div class="mt-4 flex gap-2 items-center flex-wrap">
            <span class="text-sm text-slate-600">{$t('This photo is')}</span>
            <select bind:value={cameraStage} class="input !py-1.5 !text-sm w-auto">
              <option value="during_repair">{$t('during the repair')}</option>
              <option value="completed">{$t('of the finished repair')}</option>
            </select>
            <button class="btn-ghost btn-sm ml-auto" on:click={() => (showCamera = false)}>{$t('Cancel')}</button>
          </div>
          <div class="mt-3"><CameraCapture on:capture={onCapture} maxLongestEdge={2000} quality={0.82} /></div>
        {/if}
      </section>
    </div>

    <!-- ── What to do next ─────────────────────────────────────────── -->
    <div class="lg:col-span-2 space-y-4 lg:sticky lg:top-6">
      {#if !isFinished}
        <section class="card p-5">
          <h2 class="font-semibold">{$t('Repairer')}</h2>
          <p class="mt-1 text-sm text-slate-600">{$t('Assign the volunteer doing this repair. They do not need to be signed in.')}</p>
          <div class="mt-3 grid sm:grid-cols-2 gap-2">
            <div>
              <label class="label" for="assign-primary">{$t('Repairer')}</label>
              <select id="assign-primary" class="input" bind:value={assignId}>
                <option value="">{$t('Nobody yet')}</option>
                {#each volunteers as v (v.id)}
                  <option value={v.id}>{v.displayName}</option>
                {/each}
              </select>
            </div>
            <div>
              <label class="label" for="assign-second">{$t('Second repairer (optional)')}</label>
              <select id="assign-second" class="input" bind:value={assign2Id} disabled={!assignId}>
                <option value="">{$t('Nobody')}</option>
                {#each volunteers.filter((v) => v.id !== assignId) as v (v.id)}
                  <option value={v.id}>{v.displayName}</option>
                {/each}
              </select>
            </div>
          </div>
          <button
            class="btn-secondary w-full mt-3"
            disabled={assigning || (assignId === (detail.job.repairerId ?? '') && assign2Id === (detail.job.repairer2Id ?? ''))}
            on:click={assignRepairer}
          >
            {assigning ? $t('Saving…') : $t('Assign')}
          </button>
        </section>
      {/if}

      {#if detail.followUpJob && (status === 'waiting' || status === 'awaiting_return')}
        <section class="card p-5">
          <h2 class="font-semibold">{$t('Carried forward')}</h2>
          <p class="mt-1 text-sm text-slate-600">
            {$t('This item has been added to a later session. Carry on with the new job instead.')}
          </p>
          {#if detail.followUpJob}
            <a class="btn-primary w-full mt-4" href={`/repairer/job/${detail.followUpJob.id}`}>{$t('Open the new job')}</a>
          {/if}
        </section>
      {:else if status === 'waiting'}
        <section class="card p-5">
          <h2 class="font-semibold">{$t('Waiting for a repairer')}</h2>
          <p class="mt-1 text-sm text-slate-600">{$t('Start it and it is yours. Nobody else will pick it up.')}</p>
          <button class="btn-primary w-full mt-4" disabled={busy} on:click={claim}>{busy ? $t('Starting…') : $t('Start this repair')}</button>
          <button type="button" class="mt-2 w-full text-sm text-slate-500 hover:text-slate-800 underline underline-offset-2" disabled={busy} on:click={abandon}>{$t('Visitor left / gave up')}</button>
        </section>
      {:else if status === 'awaiting_return'}
        <section class="card p-5">
          <h2 class="font-semibold">{$t('Coming back with a part')}</h2>
          {#if detail.job.outcomeNotes}<p class="mt-2 text-sm text-slate-700 whitespace-pre-line">{detail.job.outcomeNotes}</p>{/if}
          <p class="mt-2 text-sm text-slate-600">{$t('When the visitor is back, carry on with the repair here.')}</p>
          <button class="btn-primary w-full mt-4" disabled={busy} on:click={claim}>{busy ? $t('Starting…') : $t('They are back: carry on')}</button>
          <button type="button" class="mt-2 w-full text-sm text-slate-500 hover:text-slate-800 underline underline-offset-2" disabled={busy} on:click={abandon}>{$t('Visitor left / gave up')}</button>
        </section>
      {:else if status === 'in_progress'}
        <section class="card p-5 space-y-4">
          <h2 class="font-semibold">{isMine ? $t('How did it go?') : $t('Record the outcome for {name}', { name: firstName(detail.repairer?.displayName) || $t('the repairer') })}</h2>
          {#if !isMine}
            <p class="text-sm text-slate-600 bg-slate-50 rounded-lg px-3 py-2">{$t('The repair stays credited to {name}. Assign it to yourself above if you are taking it over.', { name: firstName(detail.repairer?.displayName) || $t('the repairer') })}</p>
          {/if}
          <div class="grid grid-cols-2 gap-2" role="radiogroup" aria-label={$t('Outcome')}>
            {#each OUTCOMES as o}
              <button
                type="button"
                role="radio"
                aria-checked={outcome === o.value}
                class="rounded-xl p-3 text-center ring-1 transition {outcome === o.value ? `ring-2 ${TONE[o.tone]}` : 'ring-slate-200 bg-white hover:bg-slate-50 text-slate-700'}"
                on:click={() => (outcome = o.value)}
              >
                <svelte:component this={o.icon} size={24} class="mx-auto" />
                <span class="block mt-1 text-sm font-semibold">{$t(o.label)}</span>
                <span class="block text-[0.7rem] leading-tight text-slate-500">{$t(o.hint)}</span>
              </button>
            {/each}
          </div>

          <div>
            <p class="label">{$t('How hard was the repair?')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></p>
            <div class="grid grid-cols-3 gap-2" role="radiogroup" aria-label={$t('Difficulty of repair')}>
              {#each REPAIR_DIFFICULTIES as d}
                <button
                  type="button"
                  role="radio"
                  aria-checked={repairDifficulty === d}
                  class="rounded-lg px-2 py-2 text-sm font-medium ring-1 transition {repairDifficulty === d
                    ? 'ring-2 ring-brand-600 bg-brand-50 text-brand-900'
                    : 'ring-slate-200 bg-white hover:bg-slate-50 text-slate-700'}"
                  on:click={() => (repairDifficulty = repairDifficulty === d ? '' : d)}
                >
                  {$t(REPAIR_DIFFICULTY_LABELS[d])}
                </button>
              {/each}
            </div>
          </div>

          {#if pat}
            <div class="rounded-xl ring-1 {patNeeded ? 'ring-amber-200 bg-amber-50/60' : 'ring-slate-200'} p-4 space-y-3">
              <label class="flex items-start gap-3 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  class="h-5 w-5 rounded border-slate-300 text-brand-600 mt-0.5"
                  checked={patNeeded}
                  on:change={(e) => setElectrical(e.currentTarget.checked)}
                />
                <span>
                  <span class="font-medium text-slate-900">This is an electrical item</span>
                  <span class="block text-xs text-slate-500">
                    {#if pat.itemIsElectrical === null}Set from its category.{:else}Changed for this item.{/if}
                    Electrical items need a PAT test.
                  </span>
                </span>
              </label>

              {#if patNeeded}
                {#if pat.result && !changingPat}
                  <div class="text-sm">
                    <p class="flex items-center gap-2 flex-wrap"><PatBadge result={pat.result} /> <span class="text-slate-600">{#if pat.testedByName}by {pat.testedByName}{/if}{#if pat.testedAt} at {clockTime(pat.testedAt)}{/if}</span></p>
                    {#if pat.notes}<p class="mt-1 text-slate-700 whitespace-pre-line">{pat.notes}</p>{/if}
                    <button type="button" class="mt-2 text-sm text-slate-600 underline underline-offset-2" on:click={() => { changingPat = true; patChoice = null; }}>Test it again</button>
                  </div>
                {:else}
                  <div>
                    <p class="text-sm font-medium text-slate-900 flex items-center gap-1.5"><Zap size={16} class="text-amber-700" /> PAT test result</p>
                    <div class="mt-2 grid grid-cols-3 gap-2" role="radiogroup" aria-label="PAT test result">
                      {#each PAT_RESULTS as r}
                        <button
                          type="button"
                          role="radio"
                          aria-checked={patChoice === r.value}
                          class="rounded-lg px-2 py-2 text-sm font-medium ring-1 transition {patChoice === r.value
                            ? r.value === 'pass'
                              ? 'ring-2 ring-emerald-500 bg-emerald-50 text-emerald-900'
                              : r.value === 'fail'
                                ? 'ring-2 ring-rose-500 bg-rose-50 text-rose-900'
                                : 'ring-2 ring-slate-500 bg-slate-50 text-slate-900'
                            : 'ring-slate-200 bg-white hover:bg-slate-50 text-slate-700'}"
                          on:click={() => (patChoice = r.value)}
                        >{r.label}</button>
                      {/each}
                    </div>
                    <label class="label mt-3" for="patnotes">PAT notes <span class="font-normal text-slate-400">(optional)</span></label>
                    <input id="patnotes" class="input" maxlength="500" placeholder="For example: battery only, or why it failed" bind:value={patNotes} />
                    <p class="mt-1 text-xs text-slate-500">Your name and the time are saved with the result.</p>
                  </div>
                {/if}
              {/if}
            </div>
          {/if}

          <div>
            <label class="label" for="notes">{$t(outcome === 'awaiting_return' ? 'Which part do they need to bring?' : outcome === 'cannot_repair' ? 'Why could it not be fixed?' : 'Notes')} <span class="font-normal text-slate-400">{$t('(the visitor sees these)')}</span></label>
            <textarea id="notes" class="input" rows="3" bind:value={outcomeNotes}></textarea>
          </div>
          <div>
            <label class="label" for="parts">{$t('Parts used')} <span class="font-normal text-slate-400">{$t('(optional)')}</span></label>
            <input id="parts" class="input" bind:value={partsUsed} />
          </div>

          {#if factors.length}
            <div class="rounded-xl ring-1 ring-slate-200">
              <button type="button" class="w-full flex items-center justify-between px-4 py-3 text-sm" on:click={() => (showCarbon = !showCarbon)} aria-expanded={showCarbon}>
                <span class="text-slate-700">{$t('Carbon saving:')} <strong>{savings !== '' && savings !== null ? $t('{n} kg (typed in)', { n: savings }) : estimate !== null ? $t('about {n} kg', { n: estimate }) : chosenFactor ? $t('no figure for this item') : $t('item type not chosen')}</strong></span>
                <ChevronDown size={16} class="transition {showCarbon ? 'rotate-180' : ''}" />
              </button>
              {#if showCarbon}
                <div class="px-4 pb-4 space-y-3">
                  <div>
                    <label class="label" for="ctype">{$t('What kind of thing is it?')}</label>
                    <select id="ctype" class="input" bind:value={co2FactorId}>
                      <option value={null}>{$t('Not recorded')}</option>
                      {#each factorGroups as group}
                        <optgroup label={$t(group.name)}>
                          {#each group.types as type (type.id)}
                            <option value={type.id}>{$t(type.label)}</option>
                          {/each}
                        </optgroup>
                      {/each}
                    </select>
                    <p class="text-xs text-slate-500 mt-1"><a class="underline" href="/about#carbon" target="_blank">{$t('How the figure is worked out')}</a></p>
                  </div>
                  <div>
                    <label class="label" for="esv">{$t('Or type a figure (kg, optional)')}</label>
                    <input id="esv" class="input" type="number" step="0.001" min="0" bind:value={savings} />
                  </div>
                </div>
              {/if}
            </div>
          {/if}

          {#if patBlocksFix}
            <p class="text-sm text-amber-900 bg-amber-50 rounded-lg px-3 py-2">
              {#if patEffective === 'fail'}This item failed its PAT test, so it cannot be marked as fixed. Choose "Could not fix", or test it again.
              {:else}This is an electrical item. Choose the PAT test result before you mark it as fixed.{/if}
            </p>
          {/if}
          {#if error}<p class="text-sm text-rose-700">{error}</p>{/if}
          <button class="btn-primary w-full" disabled={busy || !outcome || patBlocksFix} on:click={finish}>
            {busy ? $t('Saving…') : outcome === 'awaiting_return' ? $t('Save and pause') : outcome ? $t('Save and finish') : $t('Choose how it went')}
          </button>

          <div class="pt-2 border-t border-slate-100">
            {#if confirmRelease}
              <p class="text-sm text-slate-700">{$t('Put it back so someone else can pick it up?')}</p>
              <div class="mt-2 grid grid-cols-2 gap-2">
                <button class="btn-ghost btn-sm" on:click={() => (confirmRelease = false)}>{$t('Keep it')}</button>
                <button class="btn-secondary btn-sm" disabled={busy} on:click={release}>{$t('Put it back')}</button>
              </div>
            {:else}
              <button class="text-sm text-slate-500 hover:text-slate-800 underline underline-offset-2" on:click={() => (confirmRelease = true)}>{$t('Put it back in the queue')}</button>
            {/if}
          </div>
        </section>
      {:else if isFinished}
        <section class="card p-5 space-y-2">
          <h2 class="font-semibold">{statusLabel(detail.job.status)}{#if detail.job.completedAt} {$t('at {time}', { time: clockTime(detail.job.completedAt) })}{/if}</h2>
          {#if detail.job.outcomeNotes}<p class="text-sm text-slate-700 whitespace-pre-line">{detail.job.outcomeNotes}</p>{/if}
          {#if detail.job.partsUsed}<p class="text-sm"><span class="text-slate-500">{$t('Parts:')}</span> {detail.job.partsUsed}</p>{/if}
          {#if detail.job.repairDifficulty}<p class="text-sm"><span class="text-slate-500">{$t('Difficulty:')}</span> {$t(REPAIR_DIFFICULTY_LABELS[detail.job.repairDifficulty])}</p>{/if}
          {#if detail.job.co2SavingKg && Number(detail.job.co2SavingKg) > 0}<p class="text-sm"><span class="text-slate-500">{$t('Carbon saved:')}</span> {Number(detail.job.co2SavingKg)} kg</p>{/if}
          {#if pat?.result}
            <p class="text-sm flex items-center gap-2 flex-wrap"><PatBadge result={pat.result} /> <span class="text-slate-600">{#if pat.testedByName}{$t('by {name}', { name: pat.testedByName })} {/if}{#if pat.testedAt}{$t('at {time}', { time: clockTime(pat.testedAt) })}{/if}</span></p>
            {#if pat.notes}<p class="text-sm text-slate-700">{pat.notes}</p>{/if}
          {/if}
          {#if detail.job.cardNumber != null}
            <div class="pt-3 mt-1 border-t border-slate-100">
              <label class="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  class="h-5 w-5 rounded border-slate-300 text-brand-600 mt-0.5"
                  checked={cardReturned}
                  disabled={savingCardReturn}
                  on:change={(e) => setCardReturned(e.currentTarget.checked)}
                />
                <span class="text-sm text-slate-700">
                  {$t('Card {n} was given back', { n: detail.job.cardNumber })}
                  <span class="block text-xs text-slate-500">
                    {$t('Tick this when the visitor collects their item and hands the card back. The number is then free for another visitor.')}
                  </span>
                </span>
              </label>
            </div>
          {/if}
          {#if $cafe?.askDonationEnabled || detail.job.donationAmount != null}
            <form class="pt-3 mt-1 border-t border-slate-100" on:submit|preventDefault={saveDonation}>
              <label class="label" for="donation">{$t('Donation (€)')}</label>
              <div class="flex gap-2">
                <input
                  id="donation"
                  class="input"
                  type="number"
                  min="0"
                  max="10000"
                  step="0.01"
                  inputmode="decimal"
                  placeholder={$t('Amount')}
                  bind:value={donationInput}
                  disabled={savingDonation}
                />
                <button type="submit" class="btn-secondary shrink-0" disabled={savingDonation}>
                  {savingDonation ? $t('Saving…') : $t('Save')}
                </button>
              </div>
              <p class="mt-1 text-xs text-slate-500">{$t('Money given at the exit, if any.')}</p>
              {#if donationError}<p class="mt-1 text-sm text-rose-700">{donationError}</p>{/if}
            </form>
          {/if}
          {#if $cafe?.askSatisfactionEnabled}
          <div class="pt-3 mt-1 border-t border-slate-100">
            <p class="text-sm font-medium text-slate-700">{$t('At the exit, was the visitor satisfied?')}</p>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="rounded-xl px-4 py-2 text-sm font-semibold ring-1 transition {satisfaction === 'satisfied' ? 'ring-2 ring-emerald-500 bg-emerald-50 text-emerald-900' : 'ring-slate-200 bg-white hover:bg-slate-50 text-slate-700'}"
                disabled={savingFeedback}
                on:click={() => saveFeedback('satisfied')}
              >{$t('Satisfied')}</button>
              <button
                type="button"
                class="rounded-xl px-4 py-2 text-sm font-semibold ring-1 transition {satisfaction === 'not_satisfied' ? 'ring-2 ring-rose-500 bg-rose-50 text-rose-900' : 'ring-slate-200 bg-white hover:bg-slate-50 text-slate-700'}"
                disabled={savingFeedback}
                on:click={() => saveFeedback('not_satisfied')}
              >{$t('Not satisfied')}</button>
              {#if satisfaction}
                <button type="button" class="text-sm text-slate-500 underline underline-offset-2" disabled={savingFeedback} on:click={() => saveFeedback('')}>{$t('Clear')}</button>
              {/if}
            </div>
            <input class="input mt-3" maxlength="500" placeholder={$t('Comment (optional)')} bind:value={satisfactionComment} on:change={() => satisfaction && saveFeedback(satisfaction)} />
          </div>
          {/if}
        </section>
      {/if}
      {#if error && status !== 'in_progress'}<p class="text-sm text-rose-700">{error}</p>{/if}
    </div>
  </div>
{/if}

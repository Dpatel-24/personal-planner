// recurrence.js — the instance generator. See CLAUDE.md "Recurrence
// regeneration rule": generateInstances must NEVER touch or overwrite any
// task_instances row where is_override = true OR status != 'todo'. Everything
// else is disposable and safely recreated from the template's RRULE.
//
// Structure: two PURE functions (expandOccurrences, reconcile) hold all the
// logic and are unit-testable without a DB; generateInstances just wires them
// to Supabase. All date math goes through rrule.js — never hand-rolled.
import { RRule } from 'rrule';
import { supabase } from './supabaseClient';

// Every active series is kept materialized this far ahead of today.
export const HORIZON_DAYS = 365;

// --- Size limits -----------------------------------------------------------
// A year of a daily series is big enough to hit two API limits: a select
// returns at most 1000 rows, and a long .in() id list overflows the URL.

// `buildQuery` must return a fresh, un-awaited select on each call.
export async function fetchAllRows(buildQuery, pageSize = 1000) {
  const rows = [];
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await buildQuery().order('id').range(start, start + pageSize - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < pageSize) return rows;
  }
}

// Runs `run(chunk)` (a Supabase write) over `ids` in URL-safe batches.
export async function inChunks(ids, run, size = 100) {
  for (let i = 0; i < ids.length; i += size) {
    const { error } = await run(ids.slice(i, i + size));
    if (error) throw error;
  }
}

// --- Date helpers: everything in UTC to avoid TZ/DST drift on 'date' cols ---

function parseDateUTC(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDateUTC(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function todayUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDaysUTC(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

// --- Pure: expand a template's RRULE into occurrence date strings ----------
// Materializes only occurrences from `from` (default today) forward, within
// `windowDays`. Past occurrences are not regenerated. Respects template.active,
// template.start_date (cadence anchor), and template.end_date (hard stop).
export function expandOccurrences(template, { windowDays = HORIZON_DAYS, from } = {}) {
  if (!template.active) return [];

  const start = parseDateUTC(template.start_date);
  const fromDate = from ? parseDateUTC(from) : todayUTC();

  // Never generate before the template starts or before `from`.
  const windowStart = start > fromDate ? start : fromDate;
  let windowEnd = addDaysUTC(fromDate, windowDays);
  if (template.end_date) {
    const end = parseDateUTC(template.end_date);
    if (end < windowEnd) windowEnd = end;
  }
  if (windowStart > windowEnd) return [];

  const rule = new RRule({
    ...RRule.parseString(template.recurrence_rule),
    dtstart: start,
  });

  // between(after, before, inc=true) is inclusive of both bounds.
  return rule.between(windowStart, windowEnd, true).map(formatDateUTC);
}

// --- Pure: reconcile desired occurrences against existing rows -------------
// Returns { toInsert: [dateStr], toDelete: [row] }. Rows that are is_override
// or not 'todo' are NEVER deleted and mark their date occupied (no duplicate
// insert). Stale non-override 'todo' rows (date no longer desired) are deleted.
export function reconcile(desiredDates, existingInstances) {
  const desired = new Set(desiredDates);
  const occupied = new Set();
  const toDelete = [];

  for (const inst of existingInstances) {
    const isProtected = inst.is_override === true || inst.status !== 'todo';
    if (isProtected) {
      occupied.add(inst.scheduled_date); // keep; never touch
      continue;
    }
    // Regenerable 'todo' row previously created by us.
    if (desired.has(inst.scheduled_date)) {
      occupied.add(inst.scheduled_date); // already present — keep, don't dup
    } else {
      toDelete.push(inst); // stale — safe to recreate, remove it
    }
  }

  const toInsert = desiredDates.filter((date) => !occupied.has(date));
  return { toInsert, toDelete };
}

// Inserts one task_instances row per date, copying the template's current
// tag, pin and checklist onto each.
async function insertOccurrences(template, dates, client) {
  if (!dates.length) return;
  const rows = dates.map((date) => ({
    template_id: template.id,
    scheduled_date: date,
    status: 'todo',
    is_override: false,
    // Copy the template's CURRENT default tag onto the new row only —
    // frozen at generation time, same disposable-until-touched pattern as
    // the checklist copy below. Never live-joined at read time, so a later
    // change to default_tag_id can't retroactively affect this instance.
    tag_id: template.default_tag_id ?? null,
    // Same copy-at-generation-time pattern for pinned_position (Morning
    // Chain/Evening Winddown); null for a normal template.
    pinned_position: template.pinned_position ?? null,
  }));
  const { data: insertedRows, error: insErr } = await client.from('task_instances').insert(rows).select('id');
  if (insErr) throw insErr;

  // Checklist is copied onto brand-new instances only. Retroactively pushing
  // one onto existing instances is lib/data.js's updateTemplateAll's job.
  const { data: templateChecklist, error: tclErr } = await client
    .from('checklist_templates')
    .select('text, position')
    .eq('template_id', template.id)
    .order('position', { ascending: true });
  if (tclErr) throw tclErr;

  if (templateChecklist?.length && insertedRows?.length) {
    const checklistRows = insertedRows.flatMap((inst) =>
      templateChecklist.map((item) => ({
        instance_id: inst.id,
        text: item.text,
        position: item.position,
        is_done: false,
      }))
    );
    const { error: clInsErr } = await client.from('checklist_items').insert(checklistRows);
    if (clInsErr) throw clInsErr;
  }
}

// --- Orchestration: expand -> load existing -> reconcile -> write ----------
// The only impure part. `client` and `from` are injectable for testing.
export async function generateInstances(
  template,
  windowDays = HORIZON_DAYS,
  { client = supabase, from } = {}
) {
  const desiredDates = expandOccurrences(template, { windowDays, from });

  const existing = await fetchAllRows(() =>
    client.from('task_instances').select('*').eq('template_id', template.id)
  );

  const { toInsert, toDelete } = reconcile(desiredDates, existing);

  await inChunks(
    toDelete.map((r) => r.id),
    (ids) => client.from('task_instances').delete().in('id', ids)
  );

  await insertOccurrences(template, toInsert, client);

  // Record how far this series now reaches, so the rolling top-up below
  // starts after it.
  const through = formatDateUTC(addDaysUTC(from ? parseDateUTC(from) : todayUTC(), windowDays));
  const { error: markErr } = await client
    .from('task_templates')
    .update({ generated_through: through })
    .eq('id', template.id);
  if (markErr) throw markErr;

  return {
    desired: desiredDates.length,
    inserted: toInsert.length,
    deleted: toDelete.length,
  };
}

// --- Rolling top-up --------------------------------------------------------
// Keeps every active series materialized `windowDays` ahead of `today`.
// generateInstances only runs on create/edit, so without this a series simply
// runs out HORIZON_DAYS later. INSERT-ONLY, and only for dates after the series'
// generated_through mark: re-running reconcile here would resurrect
// occurrences the user deleted or moved. Past dates are not backfilled.
export async function extendRecurringHorizon({ today, windowDays = HORIZON_DAYS, client = supabase }) {
  const { data: templates, error } = await client.from('task_templates').select('*').eq('active', true);
  if (error) throw error;

  const start = parseDateUTC(today);
  const target = formatDateUTC(addDaysUTC(start, windowDays));
  let inserted = 0;

  for (const template of templates ?? []) {
    const through = template.generated_through;
    if (through && through >= target) continue;

    const dayAfter = through ? formatDateUTC(addDaysUTC(parseDateUTC(through), 1)) : today;
    const from = dayAfter > today ? dayAfter : today;
    const span = Math.round((parseDateUTC(target) - parseDateUTC(from)) / 86400000);
    const dates = expandOccurrences(template, { from, windowDays: span });

    // Claim the range first: if another tab or device moved the mark since we
    // read it, this matches no row and we skip instead of inserting twice.
    let claim = client.from('task_templates').update({ generated_through: target }).eq('id', template.id);
    claim = through ? claim.eq('generated_through', through) : claim.is('generated_through', null);
    const { data: claimed, error: claimErr } = await claim.select('id');
    if (claimErr) throw claimErr;
    if (!claimed?.length || !dates.length) continue;

    try {
      const existing = await fetchAllRows(() =>
        client.from('task_instances').select('scheduled_date').eq('template_id', template.id).gte('scheduled_date', from)
      );
      const taken = new Set(existing.map((r) => r.scheduled_date));
      const missing = dates.filter((d) => !taken.has(d));
      await insertOccurrences(template, missing, client);
      inserted += missing.length;
    } catch (e) {
      // Release the claim so a later load retries.
      await client.from('task_templates').update({ generated_through: through }).eq('id', template.id);
      throw e;
    }
  }

  return { inserted };
}

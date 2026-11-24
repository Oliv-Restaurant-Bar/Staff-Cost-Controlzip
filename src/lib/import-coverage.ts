/**
 * import-coverage.ts — week-by-week checklist of the weekly import sources
 * ========================================================================
 * Pure calculations (no network, no React) behind the checklist in «Wöchentlich — Cockpit-Bereitschaft»:
 * for the last N calendar weeks (Monday–Sunday, shown as KW) and every weekly source, was data imported
 * for every day that should have data?
 *
 * Which days «should» have data: the restaurant is not open every day, so a day only counts as expected when
 * at least one daily source has data for it (`expectedDays`). A week in which NOTHING was imported at all has
 * no such days — then every day up to yesterday counts as expected, so the week reads «missing», not «fine».
 * Today never counts as expected (data arrives afterwards). Sources with a weekly rhythm (reviews, category
 * analysis) are complete as soon as the week holds any data.
 */

import { shiftIso, diffDays } from '@/lib/import-freshness';

export type CellState = 'full' | 'partial' | 'none' | 'upcoming';

export interface CoverageWeek {
  /** ISO week number (1–53). */
  kw: number;
  /** Monday of the week (ISO date). */
  startIso: string;
  /** The 7 days Monday … Sunday. */
  days: string[];
}

export interface CoverageCell {
  state: CellState;
  /** Expected days that have data / expected days. */
  have: number;
  expected: number;
  /** Expected days WITHOUT data (ISO), ascending. */
  missing: string[];
}

/** Monday (ISO date) of the week containing `iso`. */
export function mondayOf(iso: string): string {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return shiftIso(iso, -((dow + 6) % 7));
}

/** ISO 8601 week number of a date. */
export function isoWeekNumber(iso: string): number {
  const d = new Date(`${iso}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow + 3); // Thursday of this week decides the year
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const firstDow = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDow + 3);
  return 1 + Math.round((d.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
}

/** The last `count` weeks up to and including the week of `todayIso`, oldest first. */
export function weekWindow(todayIso: string, count = 4): CoverageWeek[] {
  const thisMonday = mondayOf(todayIso);
  const weeks: CoverageWeek[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const startIso = shiftIso(thisMonday, -7 * i);
    weeks.push({
      kw: isoWeekNumber(startIso),
      startIso,
      days: Array.from({ length: 7 }, (_, k) => shiftIso(startIso, k)),
    });
  }
  return weeks;
}

/**
 * Days of the week that should have data, see the file header. `dailyDaySets` = the day sets of the
 * sources with a daily rhythm. Result: ISO days of the week up to yesterday.
 */
export function expectedDays(week: CoverageWeek, dailyDaySets: Array<Set<string>>, todayIso: string): string[] {
  const upToYesterday = week.days.filter(d => d < todayIso);
  const withData = upToYesterday.filter(d => dailyDaySets.some(s => s.has(d)));
  return withData.length > 0 ? withData : upToYesterday;
}

/** State of one source in one week. `weekly` = rhythm of one upload per week. */
export function coverageCell(
  week: CoverageWeek,
  have: Set<string>,
  expected: string[],
  todayIso: string,
  weekly = false,
): CoverageCell {
  if (weekly) {
    const any = week.days.some(d => have.has(d));
    const weekOver = week.days[6] < todayIso;
    if (any) return { state: 'full', have: 1, expected: 1, missing: [] };
    return weekOver
      ? { state: 'none', have: 0, expected: 1, missing: [] }
      : { state: 'upcoming', have: 0, expected: 0, missing: [] };
  }
  if (expected.length === 0) return { state: 'upcoming', have: 0, expected: 0, missing: [] };
  const missing = expected.filter(d => !have.has(d));
  const got = expected.length - missing.length;
  const state: CellState = missing.length === 0 ? 'full' : got === 0 ? 'none' : 'partial';
  return { state, have: got, expected: expected.length, missing };
}

/** Groups ascending ISO days into runs of consecutive days: [[from, to], …]. */
export function dayRanges(days: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const d of [...days].sort()) {
    const last = out[out.length - 1];
    if (last && diffDays(last[1], d) === 1) last[1] = d;
    else out.push([d, d]);
  }
  return out;
}

const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;

/** «14.–16.10.», «20.10.» or across months «30.09.–02.10.». */
export function formatRange([from, to]: [string, string]): string {
  if (from === to) return dm(from);
  return from.slice(5, 7) === to.slice(5, 7)
    ? `${from.slice(8, 10)}.–${dm(to)}`
    : `${dm(from)}–${dm(to)}`;
}

/** Short gap text for a row, newest gaps first, e.g. «14.–16.10., 20.10. (+2)». Empty when nothing is missing. */
export function formatGaps(missingDays: string[], maxRanges = 2): string {
  const ranges = dayRanges(missingDays).reverse();
  if (ranges.length === 0) return '';
  const shown = ranges.slice(0, maxRanges).map(formatRange).join(', ');
  return ranges.length > maxRanges ? `${shown} (+${ranges.length - maxRanges})` : shown;
}

export interface WeekSummary {
  /** Sources fully covered in this week. */
  full: number;
  total: number;
  /** Labels of sources that are not fully covered. */
  open: string[];
}

/** Per week: how many sources are complete and which are not (upcoming cells are ignored). */
export function summarizeWeek(rows: Array<{ label: string; cell: CoverageCell }>): WeekSummary {
  const due = rows.filter(r => r.cell.state !== 'upcoming');
  return {
    full: due.filter(r => r.cell.state === 'full').length,
    total: due.length,
    open: due.filter(r => r.cell.state !== 'full').map(r => r.label),
  };
}

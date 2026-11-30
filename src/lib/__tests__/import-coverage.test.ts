import { describe, it, expect } from 'vitest';
import {
  mondayOf, isoWeekNumber, weekWindow, expectedDays, coverageCell, dayRanges, formatGaps, formatRange, summarizeWeek,
} from '../import-coverage';

// 2026-11-23 is a Monday (KW 48).
const TODAY = '2026-11-25'; // Wednesday

describe('week helpers', () => {
  it('finds Monday and ISO week number', () => {
    expect(mondayOf('2026-11-25')).toBe('2026-11-23');
    expect(mondayOf('2026-11-29')).toBe('2026-11-23'); // Sunday belongs to the week before the next Monday
    expect(mondayOf('2026-11-23')).toBe('2026-11-23');
    expect(isoWeekNumber('2026-11-23')).toBe(48);
    expect(isoWeekNumber('2026-09-14')).toBe(38); // client files are «KW38»
    expect(isoWeekNumber('2027-01-01')).toBe(53); // Friday belongs to the last week of 2026
    expect(isoWeekNumber('2024-12-30')).toBe(1);  // belongs to week 1 of 2025
  });

  it('builds the last 4 weeks, oldest first, Monday–Sunday', () => {
    const w = weekWindow(TODAY, 4);
    expect(w.map(x => x.kw)).toEqual([45, 46, 47, 48]);
    expect(w[3].startIso).toBe('2026-11-23');
    expect(w[3].days).toHaveLength(7);
    expect(w[3].days[6]).toBe('2026-11-29');
  });
});

describe('expectedDays', () => {
  const week = weekWindow(TODAY, 4)[2]; // KW47: 16.–22.11.
  it('counts only days where some daily source has data (closed days are not expected)', () => {
    const umsatz = new Set(['2026-11-17', '2026-11-18', '2026-11-19']);
    const gaeste = new Set(['2026-11-17', '2026-11-20']);
    expect(expectedDays(week, [umsatz, gaeste], TODAY)).toEqual(['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20']);
  });

  it('falls back to every past day when nothing was imported at all', () => {
    expect(expectedDays(week, [new Set(), new Set()], TODAY)).toHaveLength(7);
  });

  it('never expects today or the future', () => {
    const cur = weekWindow(TODAY, 4)[3]; // 23.–29.11., today = 25.11.
    expect(expectedDays(cur, [new Set()], TODAY)).toEqual(['2026-11-23', '2026-11-24']);
  });
});

describe('coverageCell', () => {
  const week = weekWindow(TODAY, 4)[2];
  const expected = ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];

  it('full / partial / none', () => {
    expect(coverageCell(week, new Set(expected), expected, TODAY).state).toBe('full');
    const partial = coverageCell(week, new Set(['2026-11-17', '2026-11-18']), expected, TODAY);
    expect(partial).toMatchObject({ state: 'partial', have: 2, expected: 4, missing: ['2026-11-19', '2026-11-20'] });
    expect(coverageCell(week, new Set(), expected, TODAY).state).toBe('none');
  });

  it('is «upcoming» when no day is due yet (today is Monday)', () => {
    const monday = '2026-11-23';
    const cur = weekWindow(monday, 1)[0];
    expect(coverageCell(cur, new Set(), expectedDays(cur, [new Set()], monday), monday).state).toBe('upcoming');
  });

  it('weekly rhythm: any data in the week is enough; a running week without data is not overdue', () => {
    expect(coverageCell(week, new Set(['2026-11-19']), [], TODAY, true).state).toBe('full');
    expect(coverageCell(week, new Set(), [], TODAY, true).state).toBe('none');
    const cur = weekWindow(TODAY, 4)[3];
    expect(coverageCell(cur, new Set(), [], TODAY, true).state).toBe('upcoming');
  });
});

describe('gap text', () => {
  it('groups consecutive days into ranges', () => {
    expect(dayRanges(['2026-10-14', '2026-10-15', '2026-10-16', '2026-10-20'])).toEqual([
      ['2026-10-14', '2026-10-16'], ['2026-10-20', '2026-10-20'],
    ]);
    expect(dayRanges(['2026-09-30', '2026-10-01', '2026-10-02'])).toEqual([['2026-09-30', '2026-10-02']]);
    expect(dayRanges([])).toEqual([]);
  });

  it('formats ranges, newest first, with a «+N» tail', () => {
    expect(formatRange(['2026-10-14', '2026-10-16'])).toBe('14.–16.10.');
    expect(formatRange(['2026-10-20', '2026-10-20'])).toBe('20.10.');
    expect(formatRange(['2026-09-30', '2026-10-02'])).toBe('30.09.–02.10.');
    expect(formatGaps(['2026-10-14', '2026-10-15', '2026-10-20'])).toBe('20.10., 14.–15.10.');
    expect(formatGaps(['2026-10-01', '2026-10-05', '2026-10-09', '2026-10-13'])).toBe('13.10., 09.10. (+2)');
    expect(formatGaps([])).toBe('');
  });
});

describe('summarizeWeek', () => {
  const cell = (state: 'full' | 'partial' | 'none' | 'upcoming') => ({ state, have: 0, expected: 0, missing: [] });
  it('ignores upcoming cells and lists open sources', () => {
    const s = summarizeWeek([
      { label: 'A', cell: cell('full') }, { label: 'B', cell: cell('partial') },
      { label: 'C', cell: cell('none') }, { label: 'D', cell: cell('upcoming') },
    ]);
    expect(s).toEqual({ full: 1, total: 3, open: ['B', 'C'] });
  });
});

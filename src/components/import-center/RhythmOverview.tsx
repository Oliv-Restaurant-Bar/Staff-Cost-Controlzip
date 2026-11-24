/**
 * RhythmOverview — Import-Center nach Rhythmus (Wöchentlich / Monatlich / Einmalig)
 * =================================================================================
 * 1. «Cockpit-Bereitschaft»: pro Wochenquelle «vollständig bis TT.MM.JJJJ»
 *    (= letztes Datum MIT Daten, nicht der Import-Zeitstempel) mit Ampel und
 *    Import-Button direkt in der Zeile.
 * 2. «Monatlich»: Ist-Kosten Buchhaltung, Warenrechnungen (laufend).
 * 3. «Einmalig / selten» (eingeklappt): Jahres-Nachträge (Kosten/Personal),
 *    «Jahre abschliessen» (Jahres-Schreibschutz, Admin), Budget, Stammdaten.
 *
 * Mandantengetrennt: zeigt immer den Stand des aktiven Mandanten. Die
 * eigentliche Import-Logik (Vorschau, Upsert, Backup, Undo) bleibt in den
 * bestehenden Sektionen/Seiten — die Buttons springen nur dorthin.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Upload, RefreshCw, Loader2, CalendarCheck2, CalendarClock, Archive,
  ChevronDown, ChevronRight, Lock,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTenant } from '@/contexts/TenantContext';
import {
  loadWeeklyFreshness, loadWeeklyDaySets, summarizeReadiness, fmtIsoShort, WEEKLY_SOURCES,
  type SourceFreshness, type WeeklySourceId,
} from '@/lib/import-freshness';
import {
  weekWindow, expectedDays, coverageCell, formatGaps, formatRange, dayRanges, summarizeWeek,
  type CoverageCell, type CoverageWeek,
} from '@/lib/import-coverage';
import { fetchImportRuns, IMPORT_UNDO_LOG_EVENT, type ImportRunEntry, type ImportSourceKey } from '@/lib/import-undo-store';
import { format } from 'date-fns';
import { tenantKey } from '@/lib/tenant-utils';
import { erfolgsrechnungCoverage, warenrechnungenCoverage } from '@/lib/import-tasks-db';
import { getLockState, lockYear, unlockYear, formatLockedAt, type PriorYearLockState } from '@/lib/prior-year-lock';
import { usePermissions } from '@/hooks/usePermissions';
import { IMPORT_SECTION_OPEN_EVENT } from '@/components/import-center/ImportGroupCards';
import { UnifiedImportDropZone } from '@/components/import-center/UnifiedImportDropZone';
import { getEntries, subscribe } from '@/lib/unified-import/queue-store';
import { weeklyCoverage, type WeeklySourceKey } from '@/lib/unified-import/weekly-sources';
import { tr } from '@/lib/unified-import/strings';

/** Sektion aufklappen + hinscrollen (gleicher Mechanismus wie die Gruppen-Karten). */
function openSection(anchor: string) {
  window.dispatchEvent(new CustomEvent(IMPORT_SECTION_OPEN_EVENT, { detail: anchor }));
  setTimeout(() => {
    document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 100);
}

/** Ziel eines Zeilen-Buttons: Anker auf der Seite ODER eigene Route. */
type RowAction = { anchor: string } | { route: string };

function ActionButton({ action, label = 'Import' }: { action: RowAction; label?: string }) {
  if ('route' in action) {
    return (
      <Link to={action.route}>
        <Button size="sm" variant="outline" className="h-7 px-2.5 text-[11px] gap-1">
          <Upload className="h-3 w-3" />
          {label}
        </Button>
      </Link>
    );
  }
  return (
    <Button
      size="sm" variant="outline" className="h-7 px-2.5 text-[11px] gap-1"
      onClick={() => openSection(action.anchor)}
    >
      <Upload className="h-3 w-3" />
      {label}
    </Button>
  );
}

function CoverageChip({ info, saved = false }: { info?: { state: 'ready' | 'handed'; names: string[] }; saved?: boolean }) {
  if (!info) return null;
  // «handed» = opened in the importer, NOT saved yet — deliberately not green, so it is never read as «imported».
  // Green only when the import log holds a run for this very file (`saved`).
  const handed = info.state === 'handed';
  if (saved) {
    return (
      <span
        data-testid="coverage-chip" data-saved="true"
        title={`${tr('Gespeichert', 'Saved')}: ${info.names.join(', ')}`}
        className="inline-flex max-w-full shrink-0 items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700"
      >
        <span className="shrink-0 font-medium">✓ {tr('Gespeichert', 'Saved')}</span>
        <span className="truncate opacity-80">· {info.names[0]}{info.names.length > 1 ? ` +${info.names.length - 1}` : ''}</span>
      </span>
    );
  }
  return (
    <span
      data-testid="coverage-chip"
      title={`${handed ? tr('Im Importer geöffnet, noch nicht gespeichert', 'Opened in the importer, not saved yet') : tr('Bereit zum Öffnen', 'Ready to open')}: ${info.names.join(', ')}`}
      className={cn(
        'inline-flex max-w-full shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
        handed ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-sky-300 bg-sky-50 text-sky-700',
      )}
    >
      <span className="shrink-0 font-medium">{handed ? tr('Geöffnet, noch nicht gespeichert', 'Opened, not saved yet') : tr('Bereit', 'Ready')}</span>
      <span className="truncate opacity-80">· {info.names[0]}{info.names.length > 1 ? ` +${info.names.length - 1}` : ''}</span>
    </span>
  );
}

/** Weekly source → import log source of the same data (only where one log source maps to exactly one weekly source). */
const RUN_SOURCE: Partial<Record<WeeklySourceId, ImportSourceKey>> = {
  mirus: 'mirus-ist',
  reservationen: 'reservationen-foratable',
  rezensionen: 'feedback-rezensionen',
};

const CELL_STYLE: Record<CoverageCell['state'], string> = {
  full: 'border-emerald-300 bg-emerald-50 text-emerald-700',
  partial: 'border-amber-300 bg-amber-50 text-amber-800',
  none: 'border-red-300 bg-red-50 text-red-700',
  upcoming: 'border-border bg-muted/40 text-muted-foreground',
};

function cellText(c: CoverageCell): string {
  if (c.state === 'full') return '✓';
  if (c.state === 'partial') return `${c.have}/${c.expected}`;
  return c.state === 'none' ? '–' : '·';
}

function cellTitle(week: CoverageWeek, c: CoverageCell, weekly: boolean): string {
  const head = `KW ${week.kw} (${formatRange([week.days[0], week.days[6]])})`;
  if (c.state === 'upcoming') return `${head}: ${tr('noch nicht fällig', 'not due yet')}`;
  if (weekly) return `${head}: ${c.state === 'full' ? tr('Daten vorhanden', 'data present') : tr('keine Daten', 'no data')}`;
  if (c.state === 'full') return `${head}: ${tr(`alle ${c.expected} Tage vorhanden`, `all ${c.expected} days present`)}`;
  return `${head}: ${tr(`${c.have} von ${c.expected} Tagen`, `${c.have} of ${c.expected} days`)} — ${tr('es fehlen', 'missing')} ${dayRanges(c.missing).map(formatRange).join(', ')}`;
}

function AmpelDot({ status }: { status: SourceFreshness['status'] }) {
  return (
    <span
      className={cn(
        'inline-block h-2.5 w-2.5 rounded-full shrink-0',
        status === 'green'  && 'bg-emerald-500',
        status === 'orange' && 'bg-amber-500',
        status === 'gray'   && 'bg-muted-foreground/40',
      )}
      aria-hidden
    />
  );
}

// ── Block 1: Wöchentlich = Cockpit-Bereitschaft ────────────────────────────

export function CockpitReadinessCard() {
  const { tenantId } = useTenant();
  const [rows, setRows] = useState<SourceFreshness[] | null>(null);
  const [daySets, setDaySets] = useState<Record<WeeklySourceId, Set<string>> | null>(null);
  const [runs, setRuns] = useState<ImportRunEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [todayIso, setTodayIso] = useState(() => new Date().toISOString().slice(0, 10));
  const weeks = weekWindow(todayIso, 4);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const today = new Date().toISOString().slice(0, 10);
      setTodayIso(today);
      const from = weekWindow(today, 4)[0].startIso;
      const [fresh, sets, log] = await Promise.all([
        loadWeeklyFreshness(tenantId, today),
        loadWeeklyDaySets(tenantId, from, today).catch(() => null),
        fetchImportRuns(tenantId).catch(() => [] as ImportRunEntry[]),
      ]);
      setRows(fresh); setDaySets(sets); setRuns(log);
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => { setRows(null); setDaySets(null); void reload(); }, [reload]);

  // Keep the card current without a manual click: after a logged import run and when the tab regains focus
  // (the client saves in the opened importer and comes back here).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void reload(), 600); };
    // Focus/visibility fire in bursts and on every tab switch: refresh at most once a minute. A logged import always refreshes.
    let lastFocusReload = Date.now();
    const onFocus = () => { if (Date.now() - lastFocusReload > 60_000) { lastFocusReload = Date.now(); soon(); } };
    const onVisible = () => { if (document.visibilityState === 'visible') onFocus(); };
    window.addEventListener(IMPORT_UNDO_LOG_EVENT, soon);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(IMPORT_UNDO_LOG_EVENT, soon);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload]);

  const summary = rows ? summarizeReadiness(rows) : null;

  // Week-by-week checklist: one cell per source and week; expected days come from the daily sources.
  const dailyIds = WEEKLY_SOURCES.filter(m => m.toleranceDays < 7).map(m => m.id);
  const cellsBySource = new Map<WeeklySourceId, CoverageCell[]>();
  if (daySets) {
    const expectedPerWeek = weeks.map(w => expectedDays(w, dailyIds.map(id => daySets[id]), todayIso));
    for (const meta of WEEKLY_SOURCES) {
      cellsBySource.set(meta.id, weeks.map((w, i) =>
        coverageCell(w, daySets[meta.id], expectedPerWeek[i], todayIso, meta.toleranceDays >= 7)));
    }
  }
  /** Newest finished week (the one before the running week): the client's «what is still missing?» answer. */
  const lastDone = weeks.length >= 2 ? weeks.length - 2 : 0;
  const weekSummary = rows && daySets
    ? summarizeWeek(rows.map(r => ({ label: r.label, cell: cellsBySource.get(r.id as WeeklySourceId)![lastDone] })))
    : null;
  /** A handed file counts as saved once the import log holds a (not undone) run with exactly that file name. */
  const savedNames = new Set(runs.filter(r => !r.undone && r.fileName).map(r => r.fileName as string));
  const isSaved = (info?: { state: 'ready' | 'handed'; names: string[] }) =>
    !!info && info.state === 'handed' && info.names.every(n => savedNames.has(n));
  const lastRunOf = (id: WeeklySourceId) => {
    const key = RUN_SOURCE[id];
    return key ? runs.filter(r => r.source === key && !r.undone).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0] : undefined;
  };
  // One upload for all weekly sources: the rows show what the dropped files cover instead of one button each.
  const queued = useSyncExternalStore(subscribe, getEntries, getEntries);
  const coverage = weeklyCoverage(queued.map(e => ({ typeId: e.typeId, tagesdatenTyp: e.result.tagesdatenTyp, kpiKind: e.result.meta?.kpiKind ?? null, state: e.state, name: e.file.name })));

  return (
    <Card className="border-border bg-card shadow-sm" data-testid="cockpit-readiness-card">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <CalendarCheck2 className="h-4 w-4 text-primary" />
            Wöchentlich — Cockpit-Bereitschaft
          </CardTitle>
          <Button
            size="sm" variant="ghost" className="h-7 px-2 text-[11px] gap-1"
            onClick={() => void reload()} disabled={loading}
            data-testid="readiness-refresh"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Aktualisieren
          </Button>
        </div>
        {/* Kopfzeile: Gesamtstatus über alle Wochenquellen. */}
        {summary && (
          <div
            data-testid="readiness-summary"
            className={cn(
              'mt-1 rounded-md border px-3 py-2 text-xs',
              summary.allCurrent
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : summary.behind.length > 0
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-border bg-muted/40 text-muted-foreground',
            )}
          >
            {summary.allCurrent ? (
              <span className="font-medium">
                {tr('Alle Wochenquellen aktuell bis', 'All weekly sources current until')} {fmtIsoShort(summary.currentUntil, false)}
              </span>
            ) : summary.behind.length > 0 ? (
              <>
                <span className="font-medium">
                  {tr(`Rückstand bei ${summary.behind.length} von ${WEEKLY_SOURCES.length} Quellen`, `Behind on ${summary.behind.length} of ${WEEKLY_SOURCES.length} sources`)}
                </span>
                <span className="block text-[11px] opacity-80">{summary.behind.join(' · ')}</span>
              </>
            ) : (
              <span>{tr('Noch keine Daten importiert.', 'No data imported yet.')}</span>
            )}
            {summary.never.length > 0 && summary.behind.length > 0 && (
              <span className="block text-[11px] opacity-80">{tr('Noch nie:', 'Never:')} {summary.never.join(' · ')}</span>
            )}
          </div>
        )}
      </CardHeader>
      <CardContent className="pt-0">
        <div className="mb-3">
          <UnifiedImportDropZone embedded />
        </div>
        {!rows ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Datenstand wird geladen …
          </div>
        ) : (
          <div className="rounded-lg border" data-testid="weekly-checklist">
            {/* What is still missing: the newest finished calendar week, source by source. */}
            {weekSummary && (
              <div
                data-testid="week-summary"
                className={cn(
                  'border-b px-3 py-2 text-xs',
                  weekSummary.open.length === 0 ? 'bg-emerald-50 text-emerald-800' : 'bg-muted/40 text-foreground',
                )}
              >
                <span className="font-medium">
                  {tr(`KW ${weeks[lastDone].kw}: ${weekSummary.full} von ${weekSummary.total} Quellen vollständig`, `Week ${weeks[lastDone].kw}: ${weekSummary.full} of ${weekSummary.total} sources complete`)}
                </span>
                {weekSummary.open.length > 0 && (
                  <span className="block text-[11px] text-muted-foreground">{tr('Es fehlt noch:', 'Still missing:')} {weekSummary.open.join(' · ')}</span>
                )}
              </div>
            )}
            {/* Column header: the weeks of the checklist. */}
            <div className="flex items-center justify-end gap-1 border-b px-3 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
              <span className="mr-auto normal-case tracking-normal">{tr('✓ vollständig · 3/5 teilweise · – fehlt', '✓ complete · 3/5 partial · – missing')}</span>
              {weeks.map(w => (
                <span key={w.startIso} className="w-12 text-center" title={`${formatRange([w.days[0], w.days[6]])}`}>KW {w.kw}</span>
              ))}
            </div>
            <div className="divide-y divide-border/60">
            {rows.map(r => {
              const cells = cellsBySource.get(r.id as WeeklySourceId);
              const weekly = (WEEKLY_SOURCES.find(m => m.id === r.id)?.toleranceDays ?? 1) >= 7;
              const gaps = cells && !weekly ? formatGaps(cells.flatMap(c => c.missing)) : '';
              const run = lastRunOf(r.id as WeeklySourceId);
              return (
              <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5" data-testid={`readiness-row-${r.id}`}>
                <AmpelDot status={r.status} />
                <div className="min-w-[12rem] flex-1">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                    <span className="truncate">{r.label}</span>
                    <CoverageChip info={coverage.get(r.id as WeeklySourceKey)} saved={isSaved(coverage.get(r.id as WeeklySourceKey))} />
                  </p>
                  <p className="text-[11px] tabular-nums" data-testid={`readiness-until-${r.id}`}>
                    {r.status === 'gray' ? (
                      <span className="text-muted-foreground">{tr('noch nie importiert', 'never imported')}</span>
                    ) : (
                      <>
                        <span className="text-muted-foreground">{tr('Daten bis', 'data until')} </span>
                        <span className="font-medium">{fmtIsoShort(r.completeUntil)}</span>
                        {r.status === 'orange' && r.missingDays > 0 && (
                          <span className="text-amber-700 dark:text-amber-400"> · {tr(r.missingDays === 1 ? 'es fehlt 1 Tag' : `es fehlen ${r.missingDays} Tage`, r.missingDays === 1 ? '1 day missing' : `${r.missingDays} days missing`)}</span>
                        )}
                      </>
                    )}
                  </p>
                  {gaps && (
                    <p className="text-[11px] tabular-nums text-amber-700 dark:text-amber-400" data-testid={`readiness-gaps-${r.id}`}>
                      {tr('Lücken:', 'Gaps:')} {gaps}
                    </p>
                  )}
                  {run && (
                    <p className="truncate text-[11px] text-muted-foreground" data-testid={`readiness-last-run-${r.id}`}>
                      {tr('zuletzt importiert:', 'last import:')} {run.fileName ? `${run.fileName} · ` : ''}{format(new Date(run.timestamp), 'dd.MM.yyyy HH:mm')}
                    </p>
                  )}
                </div>
                <div className="ml-auto flex shrink-0 gap-1" data-testid={`readiness-cells-${r.id}`}>
                  {cells
                    ? cells.map((c, i) => (
                        <span
                          key={weeks[i].startIso}
                          title={cellTitle(weeks[i], c, weekly)}
                          data-testid={`cell-${r.id}-kw${weeks[i].kw}`}
                          data-state={c.state}
                          className={cn('inline-flex h-7 w-12 items-center justify-center rounded-md border text-xs font-medium tabular-nums', CELL_STYLE[c.state])}
                        >
                          {cellText(c)}
                        </span>
                      ))
                    : weeks.map(w => <span key={w.startIso} className="inline-flex h-7 w-12 items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /></span>)}
                </div>
              </div>
              );
            })}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Block 2: Monatlich ─────────────────────────────────────────────────────

const MONTH_SHORT = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

/** Last 4 months incl. the running one, oldest first. */
function monthWindow(today: Date, count = 4): Array<{ year: number; month: number; current: boolean }> {
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(today.getFullYear(), today.getMonth() - (count - 1 - i), 1);
    return { year: d.getFullYear(), month: d.getMonth() + 1, current: i === count - 1 };
  });
}

export function MonthlyBlockCard() {
  const { tenantId } = useTenant();
  const rows: Array<{ id: 'erfolgsrechnung' | 'warenrechnungen'; label: string; hint: string; action: RowAction }> = [
    { id: 'erfolgsrechnung', label: 'Kosten Buchhaltung', hint: 'monatlich nach Abschluss', action: { anchor: 'ist-kosten-buchhaltung' } },
    { id: 'warenrechnungen', label: 'Warenrechnungen',    hint: 'laufend erfassen',          action: { route: '/warenrechnungen' } },
  ];
  const months = monthWindow(new Date());
  const [done, setDone] = useState<Record<string, boolean> | null>(null);
  const [lastAt, setLastAt] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const ctx = { tenantId, tenantKey: (k: string) => tenantKey(tenantId, k) };
    const out: Record<string, boolean> = {};
    let last: string | null = null;
    await Promise.all(months.flatMap(m => {
      const ym = `${m.year}-${String(m.month).padStart(2, '0')}`;
      return [
        erfolgsrechnungCoverage(ctx, m.year, m.month)
          .then(c => { out[`erfolgsrechnung:${ym}`] = !!c.monthDone; }).catch(() => { out[`erfolgsrechnung:${ym}`] = false; }),
        Promise.resolve().then(() => {
          const c = warenrechnungenCoverage(m.year, m.month);
          out[`warenrechnungen:${ym}`] = !!c.monthDone;
          if (c.lastImportAt && (!last || c.lastImportAt > last)) last = c.lastImportAt;
        }).catch(() => { out[`warenrechnungen:${ym}`] = false; }),
      ];
    }));
    setDone(out); setLastAt(last);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  useEffect(() => {
    setDone(null); void reload();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void reload(), 600); };
    window.addEventListener(IMPORT_UNDO_LOG_EVENT, soon);
    window.addEventListener('focus', soon);
    return () => { clearTimeout(timer); window.removeEventListener(IMPORT_UNDO_LOG_EVENT, soon); window.removeEventListener('focus', soon); };
  }, [reload]);

  return (
    <Card className="border-border bg-card shadow-sm" data-testid="monthly-block-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-primary" />
          Monatlich
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0">
        <div className="flex items-center justify-end gap-1 pb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
          {months.map(m => <span key={`${m.year}-${m.month}`} className="w-12 text-center">{MONTH_SHORT[m.month - 1]}</span>)}
          <span className="w-[4.5rem]" aria-hidden />
        </div>
        <div className="divide-y divide-border/60">
          {rows.map(r => (
            <div key={r.id} className="flex items-center gap-2.5 py-1.5" data-testid={`monthly-row-${r.id}`}>
              <div className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium">{r.label}</span>
                <span className="block text-[11px] text-muted-foreground">
                  {r.hint}
                  {r.id === 'warenrechnungen' && lastAt && ` · ${tr('zuletzt erfasst:', 'last entered:')} ${format(new Date(lastAt), 'dd.MM.yyyy HH:mm')}`}
                </span>
              </div>
              <div className="flex shrink-0 gap-1" data-testid={`monthly-cells-${r.id}`}>
                {months.map(m => {
                  const ym = `${m.year}-${String(m.month).padStart(2, '0')}`;
                  const ok = done?.[`${r.id}:${ym}`];
                  const state: CoverageCell['state'] = done == null ? 'upcoming' : ok ? 'full' : m.current ? 'upcoming' : 'none';
                  const label = `${MONTH_SHORT[m.month - 1]} ${m.year}`;
                  return (
                    <span
                      key={ym}
                      data-testid={`monthly-cell-${r.id}-${ym}`}
                      data-state={state}
                      title={`${label}: ${ok ? tr('Daten vorhanden', 'data present') : m.current ? tr('läuft noch', 'still running') : tr('keine Daten', 'no data')}`}
                      className={cn('inline-flex h-7 w-12 items-center justify-center rounded-md border text-xs font-medium', CELL_STYLE[state])}
                    >
                      {state === 'full' ? '✓' : state === 'none' ? '–' : '·'}
                    </span>
                  );
                })}
              </div>
              <ActionButton action={r.action} />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

// ── Block 3: Einmalig / selten (eingeklappt) ───────────────────────────────

export function RareBlockCard() {
  const { tenantId } = useTenant();
  const { isAdmin } = usePermissions();
  const darfAbschliessen = isAdmin;
  const [open, setOpen] = useState(false);
  // Jahres-Abschluss (prior_year_locked:<tenant>:<jahr>): EIN gemeinsamer Lock
  // pro Jahr — ein abgeschlossenes Jahr ist in ALLEN Import-Pfaden
  // schreibgeschützt (Tagesdaten-Import, Jahres-Sektionen, commitGastronoviDays).
  const currentYear = new Date().getFullYear();
  // Abschliessbar: die letzten 4 Jahre vor dem laufenden Jahr.
  const lockYears = Array.from({ length: 4 }, (_, i) => currentYear - 1 - i);
  const [locks, setLocks] = useState<Record<number, PriorYearLockState>>({});
  const [busyYear, setBusyYear] = useState<number | null>(null);

  const refreshLocks = useCallback(() => {
    let alive = true;
    void Promise.all(lockYears.map(async y => [y, await getLockState(tenantId, y)] as const))
      .then(entries => { if (alive) setLocks(Object.fromEntries(entries)); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, currentYear]);

  // Sperr-Status erst beim Aufklappen laden (Block ist standardmässig zu).
  useEffect(() => {
    if (!open) return;
    return refreshLocks();
  }, [open, refreshLocks]);

  /** Jahr abschliessen/entsperren (nur Admin, mit Bestätigung). */
  const toggleYear = async (jahr: number, locked: boolean) => {
    const frage = locked
      ? `Jahr ${jahr} wieder entsperren? Importe in dieses Jahr sind danach wieder möglich.`
      : `Jahr ${jahr} abschliessen (festschreiben)? Alle Importe in dieses Jahr werden danach blockiert, bis ein Admin es wieder entsperrt.`;
    if (!window.confirm(frage)) return;
    setBusyYear(jahr);
    try {
      const ok = locked ? await unlockYear(tenantId, jahr) : await lockYear(tenantId, jahr);
      if (!ok) throw new Error('Speichern fehlgeschlagen');
      setLocks(prev => ({ ...prev, [jahr]: { ...prev[jahr], locked: !locked } }));
      refreshLocks();
    } catch (err) {
      console.error('[JAHR-ABSCHLUSS] Umschalten fehlgeschlagen:', err);
      window.alert(`Jahr ${jahr}: Änderung fehlgeschlagen — bitte erneut versuchen.`);
    } finally {
      setBusyYear(null);
    }
  };

  // Jahr-neutrale Nachtrags-Importe (Sektionen unterstützen jedes Jahr per
  // Dropdown/Erkennung); der frühere separate «Vorjahr-Umsatz»-Einstieg
  // entfällt — Tagesumsätze laufen über den Tagesdaten-Import (Jahr-Dropdown).
  // «Kosten Buchhaltung» ist EIN Import (monatlich + ganzes Jahr als Option).
  const jahresRows: Array<{ source: string; label: string; anchor: string }> = [
    { source: 'kosten',   label: 'Kosten Buchhaltung (Monat oder ganzes Jahr)', anchor: 'ist-kosten-buchhaltung' },
    { source: 'personal', label: 'Personalkosten je Jahr (ohne laufendes Jahr)', anchor: 'personalkosten-vorjahr' },
  ];
  const otherRows: Array<{ id: string; label: string; action: RowAction }> = [
    { id: 'budget', label: 'Budget', action: tenantId === 'beaulieu' ? { anchor: 'beaulieu-budget' } : { route: '/budget' } },
    {
      id: 'mitarbeiter', label: 'Mitarbeiter-Stammdaten',
      action: tenantId === 'beaulieu' ? { anchor: 'beaulieu-mitarbeiter' } : { route: '/personal-stamm' },
    },
  ];

  return (
    <Card className="border-border bg-card shadow-sm" data-testid="rare-block-card">
      <CardHeader className="pb-2 cursor-pointer select-none" onClick={() => setOpen(o => !o)}>
        <CardTitle className="text-sm flex items-center gap-2" data-testid="rare-block-toggle">
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          <Archive className="h-4 w-4 text-primary" />
          Einmalig / selten
          <span className="text-[11px] font-normal text-muted-foreground">Jahres-Nachträge · Jahresabschluss · Budget · Stammdaten</span>
        </CardTitle>
      </CardHeader>
      {open && (
        <CardContent className="pt-0">
          {/* Jahres-Importe (Jahr-Dropdown in den Sektionen) */}
          <div className="text-[11px] font-medium text-muted-foreground mb-1">Jahres-Importe</div>
          <div className="divide-y divide-border/60">
            {jahresRows.map(r => (
              <div key={r.source} className="flex items-center gap-2.5 py-1.5" data-testid={`rare-row-${r.source}`}>
                <span className="text-xs font-medium flex-1 min-w-0 truncate">{r.label}</span>
                <ActionButton action={{ anchor: r.anchor }} label="Import" />
              </div>
            ))}
          </div>

          {/* Einmalig / Stammdaten */}
          <div className="mt-3 pt-2 border-t border-border/60">
            <div className="text-[11px] font-medium text-muted-foreground mb-1">Einmalig / Stammdaten</div>
            <div className="divide-y divide-border/60">
              {otherRows.map(r => (
                <div key={r.id} className="flex items-center gap-2.5 py-1.5" data-testid={`rare-row-${r.id}`}>
                  <span className="text-xs font-medium flex-1 min-w-0 truncate">{r.label}</span>
                  <ActionButton action={r.action} label="Öffnen" />
                </div>
              ))}
            </div>
          </div>

          {/* Selten / CRM */}
          <div className="mt-3 pt-2 border-t border-border/60" data-testid="rare-crm-block">
            <div className="text-[11px] font-medium text-muted-foreground mb-1">Selten / CRM</div>
            <div className="flex items-center gap-2.5 py-1.5" data-testid="rare-row-foratable-gaeste">
              <div className="flex-1 min-w-0">
                <span className="text-xs font-medium block truncate">Foratable Gästeexport (CRM)</span>
                <span className="text-[10px] text-muted-foreground block">
                  Befüllt das Gäste-CRM — KEINE Cockpit-Kennzahlen-Quelle (nicht der Reservations-Import)
                </span>
              </div>
              <ActionButton action={{ anchor: 'foratable-gaesteexport' }} label="Öffnen" />
            </div>
          </div>

          {/* ── Jahre abschliessen (festschreiben) ── */}
          <div className="mt-3 pt-2 border-t border-border/60" data-testid="year-close-block">
            <div className="text-[11px] font-medium text-muted-foreground mb-1">
              Jahre abschliessen — ein abgeschlossenes Jahr ist für ALLE Importe schreibgeschützt
            </div>
            <div className="divide-y divide-border/60">
              {lockYears.map(jahr => {
                const st = locks[jahr];
                const locked = !!st?.locked;
                return (
                  <div key={jahr} className="flex items-center gap-2.5 py-1.5" data-testid={`year-close-row-${jahr}`}>
                    <span className="text-xs font-medium w-12">{jahr}</span>
                    {locked ? (
                      <Badge
                        variant="outline"
                        className="h-5 px-1.5 text-[10px] gap-1 border-amber-400 text-amber-700 dark:text-amber-300"
                        data-testid={`year-close-badge-${jahr}`}
                      >
                        <Lock className="h-2.5 w-2.5" />
                        festgeschrieben{st?.lockedAt ? ` · ${formatLockedAt(st.lockedAt)}` : ''}
                      </Badge>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">offen</span>
                    )}
                    <span className="flex-1" />
                    {darfAbschliessen && (
                      <Button
                        size="sm" variant="outline"
                        className="h-7 px-2.5 text-[11px]"
                        disabled={busyYear === jahr || !st}
                        onClick={() => void toggleYear(jahr, locked)}
                        data-testid={`year-close-toggle-${jahr}`}
                      >
                        {busyYear === jahr
                          ? <Loader2 className="h-3 w-3 animate-spin" />
                          : locked ? 'Entsperren' : 'Abschliessen'}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </CardContent>
      )}
    </Card>
  );
}

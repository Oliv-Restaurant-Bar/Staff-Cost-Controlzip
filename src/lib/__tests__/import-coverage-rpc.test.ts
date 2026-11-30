import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
const from = vi.fn();

vi.mock('@/integrations/supabase/client', () => ({ supabase: { rpc: (...a: unknown[]) => rpc(...a), from: (...a: unknown[]) => from(...a) } }));
vi.mock('@/lib/supabase-kv', () => ({ kvGet: vi.fn(async () => ({})) }));
vi.mock('@/lib/reviews-store', () => ({ fetchReviewsData: vi.fn(async () => ({ singleReviews: [], monthlyRows: [] })) }));
vi.mock('@/lib/umsatz-kategorien', () => ({ loadUmsatzKategorien: vi.fn(async () => ({ werte: {} })) }));

/** Query builder stub: every chain ends in an empty result. */
const emptyBuilder = () => {
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gt', 'lte', 'like', 'not', 'order']) b[m] = () => b;
  b.limit = async () => ({ data: [], error: null });
  return b;
};

beforeEach(() => { vi.resetModules(); rpc.mockReset(); from.mockReset(); from.mockImplementation(() => emptyBuilder()); });

describe('loadWeeklyDaySets — database sources', () => {
  it('uses ONE rpc call and no per-day queries when the SQL function exists', async () => {
    rpc.mockResolvedValue({
      data: [
        { source: 'verkauf', day: '2026-11-17' }, { source: 'verkauf', day: '2026-11-18' },
        { source: 'mirus', day: '2026-11-17' }, { source: 'reservationen', day: '2026-11-20' },
      ],
      error: null,
    });
    const { loadWeeklyDaySets } = await import('../import-freshness');
    const sets = await loadWeeklyDaySets('oliv', '2026-11-02', '2026-11-23');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('import_coverage_days', { p_tenant: 'oliv', p_from: '2026-11-02', p_to: '2026-11-23' });
    expect(from).not.toHaveBeenCalled();
    expect([...sets.verkauf].sort()).toEqual(['2026-11-17', '2026-11-18']);
    expect([...sets.mirus]).toEqual(['2026-11-17']);
    expect([...sets.reservationen]).toEqual(['2026-11-20']);
  });

  it('falls back to per-day probes when the function is missing, and stops asking for it afterwards', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'function not found' } });
    const { loadWeeklyDaySets } = await import('../import-freshness');
    const sets = await loadWeeklyDaySets('oliv', '2026-11-02', '2026-11-04'); // 3 days
    expect(from).toHaveBeenCalledTimes(9); // 3 days × 3 tables
    expect(sets.verkauf.size).toBe(0);
    await loadWeeklyDaySets('oliv', '2026-11-02', '2026-11-04');
    expect(rpc).toHaveBeenCalledTimes(1); // not retried
  });
});

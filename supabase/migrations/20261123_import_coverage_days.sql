-- Import Center: days with data per database-backed weekly source, in ONE call.
-- Replaces ~70 per-day `limit 1` probes the week checklist ("Wöchentlich — Cockpit-Bereitschaft") otherwise runs.
-- SECURITY INVOKER: the caller's RLS applies exactly as for a direct select.
-- Apply manually per Supabase project (dev, prod). The app falls back to the per-day probes while this is missing.

create or replace function public.import_coverage_days(p_tenant text, p_from date, p_to date)
returns table(source text, day date)
language sql
stable
security invoker
set search_path = public
as $$
  select 'verkauf'::text, d.sale_date::date
    from (select distinct sale_date from public.product_sales
           where restaurant_id = p_tenant and sale_date between p_from and p_to) d
  union all
  select 'mirus'::text, d.date::date
    from (select distinct date from public.actual_hours
           where hours > 0 and date between p_from and p_to
             and ((p_tenant = 'beaulieu' and employee_id like 'b-%')
               or (p_tenant <> 'beaulieu' and employee_id not like 'b-%'))) d
  union all
  select 'reservationen'::text, d.reservation_date::date
    from (select distinct reservation_date from public.reservation_records
           where restaurant_id = p_tenant and reservation_date between p_from and p_to) d;
$$;

grant execute on function public.import_coverage_days(text, date, date) to authenticated;

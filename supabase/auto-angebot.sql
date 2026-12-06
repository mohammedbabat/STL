-- =====================================================================
-- STL – automatisches Angebot: neue Felder in Anfragen
-- Supabase → SQL Editor → komplett einfügen → Run (wiederholbar)
-- =====================================================================
alter table public.anfragen add column if not exists umfang   text default '';
alter table public.anfragen add column if not exists helfer   integer not null default 0;
alter table public.anfragen add column if not exists fahrzeug text default 'sprinter';
alter table public.anfragen add column if not exists km_strecke numeric(8,1);
alter table public.anfragen add column if not exists km_anfahrt numeric(8,1);
alter table public.anfragen add column if not exists von_geo    text default '';
alter table public.anfragen add column if not exists nach_geo   text default '';

alter table public.anfragen drop constraint if exists anfragen_helfer_check;
alter table public.anfragen add constraint anfragen_helfer_check check (helfer between 0 and 10);

grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- Zeitlimit 30 s (Entfernungsberechnung dauert einige Sekunden)
-- Aufruf der Edge Function (Fehler blockieren nie das Speichern)
create or replace function public.stl_mail(p_event text, p_record jsonb)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'stl_mail_secret' limit 1;
  if v_secret is null then return; end if;
  perform net.http_post(
    url     := 'https://qgufryptrecdlekwbslg.supabase.co/functions/v1/stl-mail',
    body    := jsonb_build_object('event', p_event, 'record', p_record),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-stl-secret', v_secret),
    timeout_milliseconds := 30000
  );
exception when others then
  raise warning 'STL-Mail (%) fehlgeschlagen: %', p_event, sqlerrm;
end;
$$;
revoke all on function public.stl_mail(text, jsonb) from public, anon, authenticated;

select 'Felder für automatisches Angebot angelegt' as status;

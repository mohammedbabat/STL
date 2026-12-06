-- =====================================================================
-- STL – automatische E-Mails (über Edge Function "stl-mail")
-- Supabase → SQL Editor → komplett einfügen → Run (wiederholbar)
--
--   neue Anfrage                → Admins + Eingangsbestätigung an Kunden
--   Angebot auf "Gesendet"      → Kunde
--   Angebot angenommen/abgelehnt→ Admins (+ Auftragsbestätigung an Kunden)
--   Rechnung auf "Offen"        → Kunde
--   Storniert (Anfrage/Auftrag/Rechnung) → Kunde storniert: Admins + Kunde
--                                          Admin storniert: Kunde
-- =====================================================================

create extension if not exists pg_net with schema extensions;

-- Alte Version (neue-anfrage-mail) entfernen, falls vorhanden
drop trigger if exists anfrage_benachrichtigen on public.anfragen;
drop function if exists public.anfrage_benachrichtigen();

-- Gemeinsames Geheimnis im Vault (nur beim ersten Lauf erzeugt)
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'stl_mail_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'stl_mail_secret',
                                'Geheimnis für die Edge Function stl-mail');
  end if;
end $$;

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

-- Anfragen
create or replace function public.trg_mail_anfrage()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.stl_mail('anfrage_neu', to_jsonb(new));
  return new;
end;
$$;
drop trigger if exists mail_anfrage on public.anfragen;
create trigger mail_anfrage after insert on public.anfragen
  for each row execute function public.trg_mail_anfrage();

-- Angebote
create or replace function public.trg_mail_angebot()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    if new.status = 'Gesendet'   then perform public.stl_mail('angebot_gesendet',   to_jsonb(new)); end if;
    if new.status = 'Angenommen' then perform public.stl_mail('angebot_angenommen', to_jsonb(new)); end if;
    if new.status = 'Abgelehnt'  then perform public.stl_mail('angebot_abgelehnt',  to_jsonb(new)); end if;
  end if;
  return new;
end;
$$;
drop trigger if exists mail_angebot on public.angebote;
create trigger mail_angebot after insert or update of status on public.angebote
  for each row execute function public.trg_mail_angebot();

-- Rechnungen
create or replace function public.trg_mail_rechnung()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'Offen' and (tg_op = 'INSERT' or old.status is distinct from 'Offen') then
    perform public.stl_mail('rechnung_offen', to_jsonb(new));
  end if;
  return new;
end;
$$;
drop trigger if exists mail_rechnung on public.rechnungen;
create trigger mail_rechnung after insert or update of status on public.rechnungen
  for each row execute function public.trg_mail_rechnung();

-- Stornierungen
--   Anfrage storniert durch Kunden → Admins + Bestätigung an Kunden
--   Anfrage/Auftrag/Rechnung storniert durch Admin → Kunde
create or replace function public.trg_mail_storno()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_durch text := case when public.is_admin() then 'admin' else 'kunde' end;
begin
  if new.status = 'Storniert' and old.status is distinct from 'Storniert' then
    perform public.stl_mail(tg_argv[0], to_jsonb(new) || jsonb_build_object('storniert_durch', v_durch));
  end if;
  return new;
end;
$$;
drop trigger if exists mail_storno_anfrage on public.anfragen;
create trigger mail_storno_anfrage after update of status on public.anfragen
  for each row execute function public.trg_mail_storno('anfrage_storniert');
drop trigger if exists mail_storno_auftrag on public.auftraege;
create trigger mail_storno_auftrag after update of status on public.auftraege
  for each row execute function public.trg_mail_storno('auftrag_storniert');
drop trigger if exists mail_storno_rechnung on public.rechnungen;
create trigger mail_storno_rechnung after update of status on public.rechnungen
  for each row execute function public.trg_mail_storno('rechnung_storniert');

revoke all on function public.trg_mail_anfrage(), public.trg_mail_angebot(), public.trg_mail_rechnung(),
  public.trg_mail_storno() from public, anon, authenticated;

-- Admin: offene Rechnung erneut per E-Mail an den Kunden senden
create or replace function public.rechnung_erneut_senden(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare r public.rechnungen;
begin
  if not public.is_admin() then raise exception 'Keine Berechtigung'; end if;
  select * into r from public.rechnungen where id = p_id;
  if not found then raise exception 'Rechnung nicht gefunden'; end if;
  if r.status <> 'Offen' then raise exception 'Nur offene Rechnungen können gesendet werden'; end if;
  perform public.stl_mail('rechnung_offen', to_jsonb(r));
end;
$$;
revoke all on function public.rechnung_erneut_senden(bigint) from public, anon;
grant execute on function public.rechnung_erneut_senden(bigint) to authenticated;

-- Edge Function liest mit service_role
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- Die Edge Function liest das Geheimnis selbst (nur mit service_role möglich)
create or replace function public.stl_mail_secret()
returns text language sql security definer set search_path = public as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'stl_mail_secret' limit 1;
$$;
revoke all on function public.stl_mail_secret() from public, anon, authenticated;
grant execute on function public.stl_mail_secret() to service_role;

select 'Mail-Trigger eingerichtet' as status;

-- Fehlersuche: letzte Antworten der Edge Function
-- select id, status_code, content from net._http_response order by id desc limit 10;

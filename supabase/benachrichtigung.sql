-- =====================================================================
-- STL – E-Mail an die Admins bei jeder neuen Kundenanfrage
-- Supabase → SQL Editor → komplett einfügen → Run (wiederholbar)
-- Voraussetzung: Edge Function "neue-anfrage-mail" ist angelegt.
-- =====================================================================

-- 1. Erweiterung für HTTP-Aufrufe aus der Datenbank
create extension if not exists pg_net with schema extensions;

-- 2. Gemeinsames Geheimnis im Vault (wird nur beim ersten Lauf erzeugt)
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'anfrage_webhook_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'anfrage_webhook_secret',
                                'Geheimnis für die Edge Function neue-anfrage-mail');
  end if;
end $$;

-- 3. Trigger-Funktion: ruft die Edge Function auf (Fehler blockieren die Anfrage nie)
create or replace function public.anfrage_benachrichtigen()
returns trigger language plpgsql security definer set search_path = public, extensions as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'anfrage_webhook_secret' limit 1;
  if v_secret is null then
    return new;
  end if;
  perform net.http_post(
    url     := 'https://qgufryptrecdlekwbslg.supabase.co/functions/v1/neue-anfrage-mail',
    body    := jsonb_build_object('record', to_jsonb(new)),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_secret)
  );
  return new;
exception when others then
  raise warning 'Anfrage-Benachrichtigung fehlgeschlagen: %', sqlerrm;
  return new;
end;
$$;

revoke all on function public.anfrage_benachrichtigen() from public, anon, authenticated;

drop trigger if exists anfrage_benachrichtigen on public.anfragen;
create trigger anfrage_benachrichtigen
  after insert on public.anfragen
  for each row execute function public.anfrage_benachrichtigen();

-- 4. Geheimnis anzeigen → als Secret ANFRAGE_WEBHOOK_SECRET in der Edge Function eintragen
select decrypted_secret as "ANFRAGE_WEBHOOK_SECRET (kopieren)"
  from vault.decrypted_secrets where name = 'anfrage_webhook_secret';

-- Test ohne Kunden (nach Einrichtung): letzte Antworten der Edge Function ansehen
-- select id, status_code, content from net._http_response order by id desc limit 5;

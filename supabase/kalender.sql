-- =====================================================================
-- STL – Terminkalender: Uhrzeit für Anfragen, belegte Termine, Doppelbuchung verhindern
-- Supabase → SQL Editor → komplett einfügen → Run (wiederholbar)
-- =====================================================================
alter table public.anfragen add column if not exists wunschzeit text default '';
alter table public.anfragen add column if not exists dauer_min  integer not null default 0;

-- Belegte Zeiten (ohne persönliche Daten) – auch für Besucher ohne Anmeldung lesbar
create or replace function public.belegte_termine(p_von date, p_bis date)
returns table(datum date, von text, bis text, ganztag boolean)
language sql stable security definer set search_path = public as $$
  select a.wunschdatum,
         a.wunschzeit,
         to_char(a.wunschzeit::time + make_interval(mins => greatest(a.dauer_min, 60)), 'HH24:MI'),
         false
    from public.anfragen a
   where a.wunschdatum between p_von and p_bis
     and coalesce(a.wunschzeit, '') ~ '^\d\d:\d\d$'
     and a.status in ('Neu', 'In Bearbeitung', 'Angebot gesendet', 'Bestätigt')
     -- abgelaufene, nicht angenommene Angebote geben den Termin wieder frei
     and not exists (select 1 from public.angebote g
                      where g.anfrage_id = a.id and g.status = 'Gesendet'
                        and g.gueltig_bis is not null and g.gueltig_bis < current_date
                        and not exists (select 1 from public.angebote g2
                                        where g2.anfrage_id = a.id and g2.status = 'Angenommen'))
  union all
  -- Aufträge ohne Uhrzeit (z. B. manuell angelegt) blockieren den ganzen Tag
  select t.datum, '00:00', '23:59', true
    from public.auftraege t
   where t.datum between p_von and p_bis
     and t.status in ('Anfrage', 'Geplant')
     and not exists (select 1 from public.anfragen a
                     where a.id = t.anfrage_id and a.wunschdatum = t.datum
                       and coalesce(a.wunschzeit, '') ~ '^\d\d:\d\d$');
$$;
revoke all on function public.belegte_termine(date, date) from public;
grant execute on function public.belegte_termine(date, date) to anon, authenticated, service_role;

-- Kunde: Felder vorbelegen und Doppelbuchung verhindern
create or replace function public.stl_minuten(t text)
returns integer language sql immutable as $$
  select split_part(t, ':', 1)::int * 60 + split_part(t, ':', 2)::int;
$$;

create or replace function public.anfrage_vorbelegen()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_tag jsonb; v_von int; v_bis int; v_start int;
begin
  if not public.is_admin() then
    new.user_id  := auth.uid();
    new.kunde_id := public.meine_kunde_id();
    new.status   := 'Neu';
    new.admin_notiz := '';
    if coalesce(new.wunschzeit, '') ~ '^\d\d:\d\d$' and new.wunschdatum is not null then
      -- nur an freigegebenen Tagen und innerhalb der eingetragenen Uhrzeit
      new.dauer_min := least(greatest(coalesce(new.dauer_min, 0), 60), 600);
      select e.wert->'Kalender'->'tage'->(new.wunschdatum::text) into v_tag
        from public.einstellungen e where e.schluessel = 'firma' and jsonb_typeof(e.wert->'Kalender'->'tage') = 'object';
      if found then
        if v_tag is null or jsonb_typeof(v_tag) <> 'array' then
          raise exception 'An diesem Tag sind wir leider nicht verfügbar. Bitte wählen Sie einen grünen Tag im Kalender.';
        end if;
        v_von := public.stl_minuten(v_tag->>0); v_bis := public.stl_minuten(v_tag->>1);
        v_start := public.stl_minuten(new.wunschzeit);
        if v_start < v_von or v_start + new.dauer_min > v_bis then
          raise exception 'Diese Uhrzeit liegt außerhalb unserer Zeiten an diesem Tag (% – % Uhr).', v_tag->>0, v_tag->>1;
        end if;
      end if;
      new.dauer_min := least(greatest(coalesce(new.dauer_min, 0), 60), 600);
      if exists (select 1 from public.belegte_termine(new.wunschdatum, new.wunschdatum) b
                 where b.ganztag
                    or (new.wunschzeit::time < b.bis::time
                        and b.von::time < new.wunschzeit::time + make_interval(mins => new.dauer_min))) then
        raise exception 'Dieser Termin ist leider gerade vergeben worden. Bitte wählen Sie eine andere Uhrzeit.';
      end if;
    else
      new.wunschzeit := '';
    end if;
  end if;
  return new;
end;
$$;

select 'Kalender eingerichtet' as status;

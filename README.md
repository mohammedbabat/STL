# STL – Webseite, Kundenbereich & Verwaltung

Live: **https://mohammedbabat.github.io/STL/**

| Bereich | Wer | Inhalt |
|---|---|---|
| Startseite | alle | Leistungen, Ablauf, Kontakt, Impressum, Datenschutz |
| Kundenbereich | registrierte Kunden | Transportanfrage stellen (mit Fotos), Status sehen, Angebote online annehmen/ablehnen, Rechnungen als PDF, eigene Daten |
| Admin | nur Rolle `admin` | Dashboard, Anfragen, Aufträge, Kunden, Angebote, Rechnungen, Ausgaben, Einstellungen, Benutzer & Rollen |

Ablauf: Kunde registriert sich → stellt Anfrage → Admin öffnet Anfrage → **Angebot erstellen → „An Kunden senden"** → Kunde nimmt online an → Admin legt Auftrag an → Rechnung → Kunde sieht Rechnung im Konto.

Datenbank und Anmeldung laufen über **Supabase**. Jeder Kunde sieht durch Zeilen-Sicherheit (RLS) nur seine eigenen Daten. Ohne Supabase-Zugangsdaten läuft die Seite im **Demo-Modus** (Daten nur im Browser, Test-Logins `kunde@demo.de` / `admin@demo.de`, Passwort `demo1234`).

## Einrichtung (ca. 15 Minuten)

### 1. Supabase-Projekt anlegen
1. https://supabase.com → kostenloses Konto → **New project** (Region: *Central EU (Frankfurt)*).
2. **SQL Editor → New query** → Inhalt von `supabase/schema.sql` einfügen → **Run**.

### 2. Anmeldung konfigurieren
**Authentication → URL Configuration**
- *Site URL*: `https://mohammedbabat.github.io/STL/`
- *Redirect URLs*: `https://mohammedbabat.github.io/STL/**`

„Confirm email" eingeschaltet lassen. Für den Echtbetrieb unter **Authentication → SMTP** einen eigenen Mailserver eintragen. Der eingebaute Versand ist stark begrenzt und nur zum Testen gedacht. Die Mail-Texte lassen sich unter **Authentication → Emails** auf Deutsch anpassen.

### 3. Zugangsdaten in die Webseite eintragen
**Project Settings → API**: *Project URL* und *anon public* (bzw. *publishable*) Key oben in `index.html` eintragen:
```js
const CONFIG = {
  supabaseUrl: 'https://xxxxxxxx.supabase.co',
  supabaseKey: 'eyJ...'   // anon/publishable Key – darf öffentlich sein. NIEMALS den service_role/secret Key!
};
```

### 4. Dich zum Admin machen
1. Auf der Webseite registrieren und die E-Mail bestätigen.
2. In Supabase im **SQL Editor** ausführen:
```sql
update public.profiles set rolle = 'admin'
 where id = (select id from auth.users where email = 'deine@email.de');
```
3. Neu anmelden. Weitere Admins (z. B. Aiman) danach unter **Admin → Einstellungen → Benutzer & Rollen**.

### 5. Firmendaten eintragen
**Admin → Einstellungen**: Daraus entstehen Impressum, Kontaktbereich, Angebote und Rechnungen.

## Dateien
- `index.html` – komplette Webseite (Startseite, Kundenbereich, Admin)
- `supabase/schema.sql` – Tabellen, Zeilen-Sicherheit, Funktionen, privater Foto-Speicher

## Sicherheit
- Kunden sehen nur eigene Anfragen sowie ihnen zugeordnete Angebote und Rechnungen (keine Entwürfe).
- Angebot annehmen/ablehnen und Anfrage stornieren laufen über geprüfte Datenbankfunktionen.
- Rollen ändert nur ein Admin. Aufträge, Ausgaben und Einnahmen sind nur für Admins lesbar.
- Fotos liegen privat und werden nur über zeitlich begrenzte Links angezeigt.

## Hinweise
- Impressum und Datenschutzerklärung sind Vorlagen. Bitte vor dem Livegang prüfen lassen.
- Ausgestellte Rechnungen werden storniert, nicht gelöscht.
- Steuerliche Angaben (Kleinunternehmergrenze, EÜR) sind vereinfacht. Bitte mit dem Steuerberater abstimmen.

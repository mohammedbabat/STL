# STL – Webseite, Kundenbereich & Verwaltung

Live: **https://www.sicher-tl.de/** (vorher https://mohammedbabat.github.io/STL/)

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
- *Site URL*: `https://www.sicher-tl.de/`
- *Redirect URLs*: `https://www.sicher-tl.de/**`, `https://sicher-tl.de/**`

„Confirm email" eingeschaltet lassen. Für den Echtbetrieb unter **Authentication → SMTP** einen eigenen Mailserver eintragen. Der eingebaute Versand ist stark begrenzt und nur zum Testen gedacht. Die Mail-Texte lassen sich unter **Authentication → Emails** auf Deutsch anpassen.

### 3. Zugangsdaten in die Webseite eintragen
**Project Settings → API**: *Project URL* und *anon public* (bzw. *publishable*) Key oben in `index.html` eintragen:
```js
const CONFIG = {
  supabaseUrl: 'https://xxxxxxxx.supabase.co',
  supabaseKey: 'eyJ...'   // anon/publishable Key – darf öffentlich sein. NIEMALS den service_role/secret Key!
};
```

### 4. Admins
Diese Adressen werden **automatisch Admin**, sobald sie sich auf der Webseite registrieren und die Bestätigungs-Mail anklicken:
- `mohammed-babat@hotmail.com`
- `aimantamroq1991@gmail.com`

Die Admin-Rechte werden erst nach der Bestätigung vergeben. Ein Fremder, der sich mit einer dieser Adressen registriert, bekommt also keinen Zugriff.
Weitere Admins: unter **Admin → Einstellungen → Benutzer & Rollen** oder per SQL `insert into public.admin_emails (email) values ('adresse@beispiel.de');`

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

## E-Mail bei neuer Anfrage
Bei jeder neuen Kundenanfrage geht eine E-Mail an alle Adressen aus `admin_emails` (Mohammed und Aiman). Versendet wird über Microsoft 365 aus einem Postfach von `sicher-tl.de`. „Antworten" geht direkt an den Kunden.

1. **Absender-Postfach** in Microsoft 365 anlegen, z. B. freigegebenes Postfach `info@sicher-tl.de` (kostenlos, keine Lizenz nötig).
2. **App anlegen** (PowerShell als Admin von sicher-tl.de):
   ```powershell
   .\setup\STL-Mailversand-App.ps1 -Absender "info@sicher-tl.de"
   ```
   Gibt Tenant-ID, Client-ID, geheimen Schlüssel und Absender aus.
3. **Edge Function anlegen:** Supabase → *Edge Functions* → *Deploy a new function* → *Via Editor* → Name `neue-anfrage-mail` → Inhalt von `supabase/functions/neue-anfrage-mail/index.ts` einfügen → *Deploy*. Danach in den Einstellungen der Funktion **„Verify JWT" ausschalten**.
4. **SQL ausführen:** `supabase/benachrichtigung.sql` im SQL Editor ausführen. Am Ende wird `ANFRAGE_WEBHOOK_SECRET` angezeigt.
5. **Secrets eintragen:** Supabase → *Edge Functions* → *Secrets*: `ANFRAGE_WEBHOOK_SECRET`, `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET`, `MAIL_FROM`.
6. **Testen:** als Kunde eine Anfrage stellen. Bleibt die Mail aus: *Edge Functions → neue-anfrage-mail → Logs* ansehen oder im SQL Editor `select status_code, content from net._http_response order by id desc limit 5;`.

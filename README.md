# STL Verwaltung

Web-App für das Einzelunternehmen STL (Transport): Dashboard, Aufträge, Kunden, Angebote, Rechnungen, Ausgaben und Admin-Bereich.
Die Daten liegen in **SharePoint-Listen** (Microsoft 365). Bis die Verbindung steht, läuft die App im **Demo-Modus** (Daten nur im Browser).

## Funktionen

| Seite | Inhalt |
|---|---|
| Dashboard | Einnahmen, Ausgaben, Überschuss (vereinfachte EÜR), offene/überfällige Rechnungen, nächste Aufträge, Monatsdiagramm, Kleinunternehmer-Grenze, EÜR-Export (CSV) |
| Aufträge | Fahrten mit Datum, Kunde, Strecke, km, Preis, Quelle (Direkt, Maxmove, Check24 …), Status; „Rechnung" erstellt direkt eine Rechnung |
| Kunden | Kundenstamm mit Umsatz, Detailansicht mit allen Rechnungen/Angeboten/Aufträgen |
| Angebote | Positionen, Gültigkeit, PDF, Umwandlung in Rechnung |
| Rechnungen | Fortlaufende Nummern (RE-2026-0001), Pflichtangaben § 14 UStG, § 19-Hinweis für Kleinunternehmer, PDF, „Bezahlt" mit Zahlungsdatum, Storno statt Löschen |
| Ausgaben | Belege nach Kategorie (Kraftstoff, Versicherung, Plattformgebühren …), enthaltene MwSt |
| Admin | Firmendaten, Steuer/Nummernkreise/Texte, Datenbank-Verbindung, Sicherung/Import, EÜR-Export |

PDF: Im Druckdialog „Als PDF speichern" wählen – der Dateiname wird automatisch vorgeschlagen.

## Einrichtung

> Wichtig: Die App in **STLs eigenem Microsoft-365-Tenant** einrichten – nicht im Tenant des Arbeitgebers.

### 1. PnP-Anmelde-App (einmalig)
```powershell
Install-Module PnP.PowerShell -Scope CurrentUser
Register-PnPEntraIDAppForInteractiveLogin -ApplicationName "PnP STL" -Tenant <tenant>.onmicrosoft.com -Interactive
```
Die ausgegebene **Client-ID** wird im nächsten Schritt als `-PnPClientId` verwendet.

### 2. SharePoint-Site + Listen anlegen
```powershell
.\setup\STL-SharePoint-Setup.ps1 -TenantName "<tenant>" -PnPClientId "<PnP-Client-ID>" `
    -Owner "mohammed@<domain>" -Members "aiman@<domain>"
```
Legt `https://<tenant>.sharepoint.com/sites/STL-Verwaltung` mit den Listen Kunden, Auftraege, Angebote, Rechnungen, Ausgaben, Einstellungen und der Bibliothek „Belege" an (Versionierung aktiv).

### 3. GitHub Pages aktivieren
Repository → **Settings → Pages** → Source: *Deploy from a branch* → Branch `main`, Ordner `/ (root)`.
Adresse danach: `https://mohammedbabat.github.io/stl/`

### 4. App-Registrierung (Anmeldung)
```powershell
.\setup\STL-AppRegistrierung.ps1 -RedirectUri "https://mohammedbabat.github.io/stl/" `
    -Users "mohammed@<domain>","aiman@<domain>"
```
Gibt **Tenant-ID** und **Client-ID** aus. Nur die angegebenen Benutzer können sich anmelden.

### 5. Verbindung eintragen
In `index.html` oben unter `DEFAULT_CONFIG`:
```js
const DEFAULT_CONFIG = {
  mode: 'sharepoint',
  tenantId: '<Tenant-ID>',
  clientId: '<Client-ID>',
  siteUrl: 'https://<tenant>.sharepoint.com/sites/STL-Verwaltung'
};
```
Committen → nach ca. 1 Minute ist die App für alle Geräte (auch Aimans Handy) eingerichtet.
Alternativ pro Browser unter **Admin → Datenbank-Verbindung**. Die IDs sind keine Geheimnisse; der Zugriff ist über die Microsoft-Anmeldung geschützt.

### 6. Demo-Daten übernehmen (optional)
Im Demo-Modus **Admin → Sicherung herunterladen**, dann auf SharePoint umstellen und **Sicherung einspielen**.

## Lokal testen
```powershell
cd STL
python -m http.server 8080
# http://localhost:8080/
```

## Datenmodell (SharePoint-Listen)

| Liste | Spalten (interne Namen) |
|---|---|
| Kunden | Title (Name), Ansprechpartner, Strasse, PLZ, Ort, Telefon, Email, Notizen |
| Auftraege | Title (Beschreibung), Datum, KundeId, Von, Nach, Km, Preis, Quelle, Status, Notizen |
| Angebote | Title (Nummer), KundeId, Datum, GueltigBis, Status, Positionen (JSON), Steuersatz, Netto, Steuer, Brutto, Notizen |
| Rechnungen | Title (Nummer), KundeId, Datum, Leistungsdatum, Faellig, Status, Positionen (JSON), Steuersatz, Netto, Steuer, Brutto, BezahltAm, AngebotId, AuftragId, Notizen |
| Ausgaben | Title (Beschreibung), Datum, Kategorie, Betrag, MwStSatz, Zahlungsart, Notizen |
| Einstellungen | Title = „Firma", Wert (JSON mit Firmendaten) |

Auswahlwerte (Status, Quelle, Kategorie, Zahlungsart) sind in `index.html` und im Setup-Skript identisch – bei Änderungen beide anpassen.

## Hinweise
- Ausgestellte Rechnungen werden nicht gelöscht, sondern storniert (Nachvollziehbarkeit/GoBD). Die Versionierung in SharePoint protokolliert Änderungen.
- Belege (Quittungen, Eingangsrechnungen) als PDF in der Bibliothek „Belege" ablegen.
- Steuerliche Angaben (Kleinunternehmergrenze, EÜR) sind vereinfacht – bitte mit dem Steuerberater abstimmen.

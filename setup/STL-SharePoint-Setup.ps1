<#
.SYNOPSIS
    Legt die SharePoint-Site "STL Verwaltung" mit allen Listen (Datenbank) für die STL-Web-App an.

.DESCRIPTION
    - Erstellt (falls nicht vorhanden) eine Kommunikationswebsite
    - Legt die Listen Kunden, Auftraege, Angebote, Rechnungen, Ausgaben, Einstellungen an
    - Legt alle Spalten mit festen internen Namen an (die Web-App greift über diese Namen zu)
    - Aktiviert die Versionierung (Änderungsverlauf)
    - Legt eine Dokumentbibliothek "Belege" für Belege/Quittungen an
    - Fügt optional weitere Mitglieder (z. B. Aiman) als Mitglieder der Site hinzu
    Das Skript ist wiederholbar: Vorhandene Listen und Spalten werden übersprungen.

.PARAMETER TenantName
    Tenant-Präfix, z. B. "stltransport" für stltransport.sharepoint.com

.PARAMETER PnPClientId
    Anwendungs-ID der PnP-App-Registrierung für die interaktive Anmeldung
    (einmalig anlegen mit: Register-PnPEntraIDAppForInteractiveLogin)

.PARAMETER Owner
    UPN des Site-Besitzers (nur nötig, wenn die Site neu angelegt wird)

.PARAMETER Members
    UPNs weiterer Benutzer, die Zugriff auf die Daten erhalten sollen

.EXAMPLE
    .\STL-SharePoint-Setup.ps1 -TenantName "stltransport" -PnPClientId "xxxxxxxx-..." -Owner "mohammed@stltransport.de" -Members "aiman@stltransport.de"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$TenantName,
    [Parameter(Mandatory)][string]$PnPClientId,
    [string]$SiteAlias = "STL-Verwaltung",
    [string]$SiteTitle = "STL Verwaltung",
    [string]$Owner,
    [string[]]$Members = @()
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Modul prüfen
# ---------------------------------------------------------------------------
if (-not (Get-Module -ListAvailable -Name PnP.PowerShell)) {
    Write-Host "Installiere PnP.PowerShell ..." -ForegroundColor Yellow
    Install-Module PnP.PowerShell -Scope CurrentUser -Force -AllowClobber
}
Import-Module PnP.PowerShell

$adminUrl = "https://$TenantName-admin.sharepoint.com"
$siteUrl  = "https://$TenantName.sharepoint.com/sites/$SiteAlias"

# ---------------------------------------------------------------------------
# Datenmodell – MUSS mit SCHEMA/Auswahlwerten in index.html übereinstimmen
# Typen: Text, Note, Number, Integer, Date, Choice
# ---------------------------------------------------------------------------
$QuellenChoices   = @('Direkt','Maxmove','Check24','Empfehlung','Sonstige')
$AuftragStatus    = @('Anfrage','Geplant','Erledigt','Abgerechnet','Bezahlt','Storniert')
$AngebotStatus    = @('Entwurf','Gesendet','Angenommen','Abgelehnt')
$RechnungStatus   = @('Entwurf','Offen','Bezahlt','Storniert')
$AusgabeKategorie = @('Kraftstoff','Versicherung','Kfz-Steuer','Reparatur & Wartung','Leasing/Finanzierung','Maut & Parken','Plattformgebühren','Telefon & Internet','Büro & Software','Werbung','Sonstiges')
$Zahlungsarten    = @('Überweisung','Karte','Bar','PayPal','Lastschrift')

$Schema = [ordered]@{
    'Kunden' = @{
        TitleName = 'Name'
        Fields = @(
            @{ N='Ansprechpartner'; D='Ansprechpartner'; T='Text' }
            @{ N='Strasse';         D='Straße';          T='Text' }
            @{ N='PLZ';             D='PLZ';             T='Text' }
            @{ N='Ort';             D='Ort';             T='Text' }
            @{ N='Telefon';         D='Telefon';         T='Text' }
            @{ N='Email';           D='E-Mail';          T='Text' }
            @{ N='Notizen';         D='Notizen';         T='Note' }
        )
    }
    'Auftraege' = @{
        TitleName = 'Beschreibung'
        Fields = @(
            @{ N='Datum';   D='Datum';     T='Date' }
            @{ N='KundeId'; D='Kunden-ID'; T='Integer' }
            @{ N='Von';     D='Von';       T='Text' }
            @{ N='Nach';    D='Nach';      T='Text' }
            @{ N='Km';      D='Kilometer'; T='Number' }
            @{ N='Preis';   D='Preis';     T='Number' }
            @{ N='Quelle';  D='Quelle';    T='Choice'; C=$QuellenChoices; Def='Direkt' }
            @{ N='Status';  D='Status';    T='Choice'; C=$AuftragStatus;  Def='Geplant' }
            @{ N='Notizen'; D='Notizen';   T='Note' }
        )
    }
    'Angebote' = @{
        TitleName = 'Nummer'
        Fields = @(
            @{ N='KundeId';    D='Kunden-ID';   T='Integer' }
            @{ N='Datum';      D='Datum';       T='Date' }
            @{ N='GueltigBis'; D='Gültig bis';  T='Date' }
            @{ N='Status';     D='Status';      T='Choice'; C=$AngebotStatus; Def='Entwurf' }
            @{ N='Positionen'; D='Positionen';  T='Note' }
            @{ N='Steuersatz'; D='Steuersatz';  T='Number' }
            @{ N='Netto';      D='Netto';       T='Number' }
            @{ N='Steuer';     D='Steuer';      T='Number' }
            @{ N='Brutto';     D='Brutto';      T='Number' }
            @{ N='Notizen';    D='Notizen';     T='Note' }
        )
    }
    'Rechnungen' = @{
        TitleName = 'Nummer'
        Fields = @(
            @{ N='KundeId';        D='Kunden-ID';      T='Integer' }
            @{ N='Datum';          D='Rechnungsdatum'; T='Date' }
            @{ N='Leistungsdatum'; D='Leistungsdatum'; T='Date' }
            @{ N='Faellig';        D='Fällig am';      T='Date' }
            @{ N='Status';         D='Status';         T='Choice'; C=$RechnungStatus; Def='Offen' }
            @{ N='Positionen';     D='Positionen';     T='Note' }
            @{ N='Steuersatz';     D='Steuersatz';     T='Number' }
            @{ N='Netto';          D='Netto';          T='Number' }
            @{ N='Steuer';         D='Steuer';         T='Number' }
            @{ N='Brutto';         D='Brutto';         T='Number' }
            @{ N='BezahltAm';      D='Bezahlt am';     T='Date' }
            @{ N='AngebotId';      D='Angebots-ID';    T='Integer' }
            @{ N='AuftragId';      D='Auftrags-ID';    T='Integer' }
            @{ N='Notizen';        D='Notizen';        T='Note' }
        )
    }
    'Ausgaben' = @{
        TitleName = 'Beschreibung'
        Fields = @(
            @{ N='Datum';       D='Datum';       T='Date' }
            @{ N='Kategorie';   D='Kategorie';   T='Choice'; C=$AusgabeKategorie; Def='Kraftstoff' }
            @{ N='Betrag';      D='Betrag (brutto)'; T='Number' }
            @{ N='MwStSatz';    D='MwSt-Satz';   T='Number' }
            @{ N='Zahlungsart'; D='Zahlungsart'; T='Choice'; C=$Zahlungsarten; Def='Karte' }
            @{ N='Notizen';     D='Notizen';     T='Note' }
        )
    }
    'Einstellungen' = @{
        TitleName = 'Schlüssel'
        Fields = @(
            @{ N='Wert'; D='Wert'; T='Note' }
        )
    }
}

# ---------------------------------------------------------------------------
# Hilfsfunktionen
# ---------------------------------------------------------------------------
function Get-FieldXml {
    param([hashtable]$F)
    $id = [guid]::NewGuid().ToString('B')
    # DisplayName zunächst = interner Name, damit SharePoint den internen Namen exakt übernimmt
    $base = "ID='$id' Name='$($F.N)' StaticName='$($F.N)' DisplayName='$($F.N)'"
    switch ($F.T) {
        'Text'    { return "<Field Type='Text' $base MaxLength='255' />" }
        'Note'    { return "<Field Type='Note' $base NumLines='6' RichText='FALSE' AppendOnly='FALSE' UnlimitedLengthInDocumentLibrary='TRUE' />" }
        'Number'  { return "<Field Type='Number' $base Decimals='2' />" }
        'Integer' { return "<Field Type='Number' $base Decimals='0' />" }
        'Date'    { return "<Field Type='DateTime' $base Format='DateOnly' />" }
        'Choice'  {
            $choices = ($F.C | ForEach-Object { "<CHOICE>$([System.Security.SecurityElement]::Escape($_))</CHOICE>" }) -join ''
            $def = if ($F.Def) { "<Default>$([System.Security.SecurityElement]::Escape($F.Def))</Default>" } else { '' }
            return "<Field Type='Choice' $base Format='Dropdown' FillInChoice='FALSE'><CHOICES>$choices</CHOICES>$def</Field>"
        }
        default   { throw "Unbekannter Feldtyp: $($F.T)" }
    }
}

function Set-ListSchema {
    param([string]$ListTitle, [hashtable]$Def)

    $list = Get-PnPList -Identity $ListTitle -ErrorAction SilentlyContinue
    if (-not $list) {
        Write-Host "  Liste '$ListTitle' wird angelegt ..." -ForegroundColor Cyan
        $list = New-PnPList -Title $ListTitle -Url "Lists/$ListTitle" -Template GenericList -OnQuickLaunch
    } else {
        Write-Host "  Liste '$ListTitle' vorhanden." -ForegroundColor DarkGray
    }

    # Titel-Spalte umbenennen
    Set-PnPField -List $ListTitle -Identity 'Title' -Values @{ Title = $Def.TitleName } | Out-Null

    foreach ($f in $Def.Fields) {
        $existing = Get-PnPField -List $ListTitle -Identity $f.N -ErrorAction SilentlyContinue
        if ($existing) {
            Write-Host "    Spalte $($f.N) vorhanden." -ForegroundColor DarkGray
            continue
        }
        Add-PnPFieldFromXml -List $ListTitle -FieldXml (Get-FieldXml -F $f) | Out-Null
        Set-PnPField -List $ListTitle -Identity $f.N -Values @{ Title = $f.D } | Out-Null
        Write-Host "    Spalte $($f.N) ($($f.T)) angelegt." -ForegroundColor Green
    }

    # Standardansicht mit allen Spalten
    $view = Get-PnPView -List $ListTitle | Where-Object { $_.DefaultView } | Select-Object -First 1
    if ($view) {
        $viewFields = @('LinkTitle') + ($Def.Fields | Where-Object { $_.N -ne 'Positionen' } | ForEach-Object { $_.N })
        Set-PnPView -List $ListTitle -Identity $view.Id -Fields $viewFields | Out-Null
    }

    # Versionierung (Änderungsverlauf)
    Set-PnPList -Identity $ListTitle -EnableVersioning $true -MajorVersions 100 | Out-Null
}

# ---------------------------------------------------------------------------
# 1. Site anlegen (falls nötig)
# ---------------------------------------------------------------------------
Write-Host "Verbinde mit SharePoint-Admin ($adminUrl) ..." -ForegroundColor Yellow
Connect-PnPOnline -Url $adminUrl -ClientId $PnPClientId -Interactive

$site = Get-PnPTenantSite -Identity $siteUrl -ErrorAction SilentlyContinue
if (-not $site) {
    if (-not $Owner) { throw "Die Site $siteUrl existiert noch nicht. Bitte -Owner (UPN) angeben, damit sie angelegt werden kann." }
    Write-Host "Lege Site '$SiteTitle' an: $siteUrl ..." -ForegroundColor Yellow
    New-PnPSite -Type CommunicationSite -Title $SiteTitle -Url $siteUrl -Owner $Owner -Lcid 1031 -Wait | Out-Null
    Write-Host "Site angelegt." -ForegroundColor Green
} else {
    Write-Host "Site vorhanden: $siteUrl" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------------------
# 2. Listen und Spalten
# ---------------------------------------------------------------------------
Write-Host "Verbinde mit Site $siteUrl ..." -ForegroundColor Yellow
Connect-PnPOnline -Url $siteUrl -ClientId $PnPClientId -Interactive

foreach ($name in $Schema.Keys) {
    Set-ListSchema -ListTitle $name -Def $Schema[$name]
}

# ---------------------------------------------------------------------------
# 3. Dokumentbibliothek für Belege
# ---------------------------------------------------------------------------
if (-not (Get-PnPList -Identity 'Belege' -ErrorAction SilentlyContinue)) {
    New-PnPList -Title 'Belege' -Url 'Belege' -Template DocumentLibrary -OnQuickLaunch | Out-Null
    foreach ($y in @((Get-Date).Year, (Get-Date).Year + 1)) {
        foreach ($sub in @('Eingangsrechnungen','Ausgangsrechnungen','Tankbelege','Sonstiges')) {
            Resolve-PnPFolder -SiteRelativePath "Belege/$y/$sub" | Out-Null
        }
    }
    Set-PnPList -Identity 'Belege' -EnableVersioning $true | Out-Null
    Write-Host "  Bibliothek 'Belege' angelegt." -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# 4. Mitglieder hinzufügen (z. B. Aiman)
# ---------------------------------------------------------------------------
if ($Members.Count -gt 0) {
    $memberGroup = Get-PnPGroup -AssociatedMemberGroup
    foreach ($m in $Members) {
        try {
            Add-PnPGroupMember -Group $memberGroup -LoginName $m
            Write-Host "  $m zu '$($memberGroup.Title)' hinzugefügt." -ForegroundColor Green
        } catch {
            Write-Warning "  $m konnte nicht hinzugefügt werden: $($_.Exception.Message)"
        }
    }
}

# ---------------------------------------------------------------------------
# Zusammenfassung
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "Fertig." -ForegroundColor Green
Write-Host "Site-URL für die Web-App (Admin > Datenbank-Verbindung):" -ForegroundColor Yellow
Write-Host "  $siteUrl"
Get-PnPList | Where-Object { $_.Title -in (@($Schema.Keys) + 'Belege') } |
    Select-Object Title, ItemCount | Format-Table -AutoSize

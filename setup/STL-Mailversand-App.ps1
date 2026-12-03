﻿<#
.SYNOPSIS
    Legt im Microsoft-365-Tenant von sicher-tl.de die App "STL Webseite Mailversand" an,
    mit der die Webseite bei neuen Kundenanfragen E-Mails verschickt.

.DESCRIPTION
    Ablauf (Reihenfolge wichtig, sonst stürzt die Exchange-Anmeldung ab):
      1. Exchange Online: Absender-Postfach prüfen, Sicherheitsgruppe anlegen
      2. Microsoft Graph: App mit Anwendungsberechtigung "Mail.Send" + Administratorzustimmung,
         alte Schlüssel entfernen, neuen Schlüssel (24 Monate) erzeugen
      3. Exchange Online: App darf nur aus dem Absender-Postfach senden (ApplicationAccessPolicy)
      4. Ausgabe der Werte für Supabase (Edge Function Secrets) – auch wenn Schritt 3 scheitert
    Wiederholbar: vorhandene App/Gruppe/Richtlinie werden wiederverwendet.
    Am besten in einem NEUEN PowerShell-Fenster ausführen.

.PARAMETER Absender
    Postfach, aus dem gesendet wird, z. B. info@sicher-tl.de (muss existieren)

.EXAMPLE
    .\STL-Mailversand-App.ps1 -Absender "info@sicher-tl.de"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Absender,
    [string]$TenantDomain = 'sicher-tl.de',
    [string]$AppName = 'STL Webseite Mailversand',
    [string]$GruppenName = 'STL-Mailversand-App'
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Module installieren (noch NICHT laden)
# ---------------------------------------------------------------------------
foreach ($m in 'ExchangeOnlineManagement','Microsoft.Graph.Authentication','Microsoft.Graph.Applications') {
    if (-not (Get-Module -ListAvailable -Name $m)) {
        Write-Host "Installiere $m ..." -ForegroundColor Yellow
        Install-Module $m -Scope CurrentUser -Force -AllowClobber
    }
}

# ---------------------------------------------------------------------------
# 1. Exchange Online ZUERST verbinden
# ---------------------------------------------------------------------------
$exoOk = $false
$gruppe = $null
try {
    Import-Module ExchangeOnlineManagement
    Write-Host "Anmeldung bei Exchange Online (Browserfenster) ..." -ForegroundColor Yellow
    Connect-ExchangeOnline -ShowBanner:$false -DisableWAM
    $exoOk = $true

    if (-not (Get-EXOMailbox -Identity $Absender -ErrorAction SilentlyContinue)) {
        throw "Postfach $Absender existiert nicht. Bitte zuerst anlegen (z. B. freigegebenes Postfach) und Skript erneut starten."
    }
    Write-Host "Postfach $Absender gefunden." -ForegroundColor Green

    $gruppe = Get-DistributionGroup -Identity $GruppenName -ErrorAction SilentlyContinue
    if (-not $gruppe) {
        $alias  = ($GruppenName -replace '[^A-Za-z0-9]', '').ToLower()
        $gruppe = New-DistributionGroup -Name $GruppenName -Alias $alias -Type Security -Members $Absender
        Set-DistributionGroup -Identity $gruppe.Identity -HiddenFromAddressListsEnabled $true
        Write-Host "Sicherheitsgruppe '$GruppenName' angelegt." -ForegroundColor Green
    } elseif (-not (Get-DistributionGroupMember -Identity $GruppenName | Where-Object { $_.PrimarySmtpAddress -eq $Absender })) {
        Add-DistributionGroupMember -Identity $GruppenName -Member $Absender
    }
}
catch {
    if ($_.Exception.Message -like 'Postfach*') { throw }
    Write-Warning "Exchange Online nicht verfügbar: $($_.Exception.Message)"
    Write-Warning "Die App wird trotzdem angelegt. Die Beschränkung auf ein Postfach kann später nachgeholt werden."
}

# ---------------------------------------------------------------------------
# 2. Microsoft Graph: App, Berechtigung, Schlüssel
# ---------------------------------------------------------------------------
Import-Module Microsoft.Graph.Authentication
Import-Module Microsoft.Graph.Applications
Connect-MgGraph -TenantId $TenantDomain -Scopes 'Application.ReadWrite.All','AppRoleAssignment.ReadWrite.All' -NoWelcome
$ctx = Get-MgContext
Write-Host "Graph: angemeldet als $($ctx.Account) im Tenant $($ctx.TenantId)" -ForegroundColor Green

$graphAppId = '00000003-0000-0000-c000-000000000000'
$graphSp    = Get-MgServicePrincipal -Filter "appId eq '$graphAppId'"
$mailSend   = $graphSp.AppRoles | Where-Object { $_.Value -eq 'Mail.Send' -and $_.AllowedMemberTypes -contains 'Application' }
if (-not $mailSend) { throw 'Rolle Mail.Send nicht gefunden.' }

$app = Get-MgApplication -Filter "displayName eq '$AppName'" | Select-Object -First 1
if (-not $app) {
    $app = New-MgApplication -DisplayName $AppName -SignInAudience 'AzureADMyOrg' `
        -RequiredResourceAccess @(@{ ResourceAppId = $graphAppId; ResourceAccess = @(@{ Id = $mailSend.Id; Type = 'Role' }) })
    Write-Host "App '$AppName' angelegt." -ForegroundColor Green
} else {
    Write-Host "App '$AppName' vorhanden." -ForegroundColor DarkGray
}

$sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'" | Select-Object -First 1
if (-not $sp) {
    $sp = New-MgServicePrincipal -AppId $app.AppId
    Start-Sleep -Seconds 10
}

$vorhanden = Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -All |
    Where-Object { $_.AppRoleId -eq $mailSend.Id -and $_.ResourceId -eq $graphSp.Id }
if (-not $vorhanden) {
    New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -PrincipalId $sp.Id `
        -ResourceId $graphSp.Id -AppRoleId $mailSend.Id | Out-Null
    Write-Host "Administratorzustimmung für Mail.Send erteilt." -ForegroundColor Green
}

# Alte Schlüssel (z. B. aus abgebrochenen Läufen) entfernen, dann neuen erzeugen
$appAktuell = Get-MgApplication -ApplicationId $app.Id
foreach ($alt in @($appAktuell.PasswordCredentials | Where-Object { $_.DisplayName -like 'Supabase Edge Function*' })) {
    Remove-MgApplicationPassword -ApplicationId $app.Id -KeyId $alt.KeyId
    Write-Host "Alten Schlüssel vom $($alt.StartDateTime.ToString('dd.MM.yyyy')) entfernt." -ForegroundColor DarkGray
}
$secret = Add-MgApplicationPassword -ApplicationId $app.Id -PasswordCredential @{
    DisplayName = "Supabase Edge Function $(Get-Date -Format 'yyyy-MM-dd')"
    EndDateTime = (Get-Date).AddMonths(24)
}
Write-Host "Neuer geheimer Schlüssel erstellt (gültig bis $($secret.EndDateTime.ToString('dd.MM.yyyy')))." -ForegroundColor Green

# ---------------------------------------------------------------------------
# 3. Exchange: App nur für das Absender-Postfach zulassen
# ---------------------------------------------------------------------------
$policyOk = $false
if ($exoOk -and $gruppe) {
    try {
        $policy = Get-ApplicationAccessPolicy -ErrorAction SilentlyContinue | Where-Object { $_.AppId -eq $app.AppId }
        if (-not $policy) {
            New-ApplicationAccessPolicy -AppId $app.AppId -PolicyScopeGroupId $gruppe.PrimarySmtpAddress `
                -AccessRight RestrictAccess -Description 'STL Webseite: Mailversand nur aus Absender-Postfach' | Out-Null
            Write-Host "Zugriffsrichtlinie angelegt (kann bis zu 30 Minuten brauchen, bis sie greift)." -ForegroundColor Green
        }
        $test = Test-ApplicationAccessPolicy -Identity $Absender -AppId $app.AppId
        Write-Host "Test für $Absender : $($test.AccessCheckResult)" -ForegroundColor Yellow
        $policyOk = $true
    }
    catch {
        Write-Warning "Zugriffsrichtlinie konnte nicht gesetzt werden: $($_.Exception.Message)"
    }
    Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue
}
Disconnect-MgGraph -ErrorAction SilentlyContinue | Out-Null

# ---------------------------------------------------------------------------
# 4. Ausgabe für Supabase
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "======= In Supabase → Edge Functions → Secrets eintragen =======" -ForegroundColor Yellow
Write-Host "GRAPH_TENANT_ID      $($ctx.TenantId)"
Write-Host "GRAPH_CLIENT_ID      $($app.AppId)"
Set-Clipboard -Value $secret.SecretText
Write-Host "GRAPH_CLIENT_SECRET  ********  (in der Zwischenablage – direkt in Supabase einfügen)" -ForegroundColor Cyan
Write-Host "MAIL_FROM            $Absender"
Write-Host ""
Write-Host "Den GRAPH_CLIENT_SECRET nur dort eintragen, nicht per Mail/Chat weitergeben." -ForegroundColor Red
if (-not $policyOk -and -not $exoOk) {
    Write-Host ""
    Write-Host "Hinweis: Exchange war nicht erreichbar, die Postfach-Beschränkung wurde nicht geprüft. Ist sie schon gesetzt, kannst du das ignorieren." -ForegroundColor DarkYellow
}
elseif (-not $policyOk) {
    Write-Host ""
    Write-Warning "Die App darf noch aus ALLEN Postfächern senden. Beschränkung später in einem neuen PowerShell-Fenster nachholen:"
    Write-Host "  Connect-ExchangeOnline -DisableWAM"
    Write-Host "  New-DistributionGroup -Name '$GruppenName' -Type Security -Members '$Absender'"
    Write-Host "  New-ApplicationAccessPolicy -AppId '$($app.AppId)' -PolicyScopeGroupId '$GruppenName' -AccessRight RestrictAccess -Description 'STL Webseite'"
}

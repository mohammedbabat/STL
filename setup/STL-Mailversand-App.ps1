<#
.SYNOPSIS
    Legt im Microsoft-365-Tenant von sicher-tl.de die App "STL Webseite Mailversand" an,
    mit der die Webseite bei neuen Kundenanfragen E-Mails verschickt.

.DESCRIPTION
    - Entra-App mit Anwendungsberechtigung Microsoft Graph "Mail.Send" + Administratorzustimmung
    - Geheimer Clientschlüssel (24 Monate gültig)
    - Beschränkung auf EIN Postfach (Absender) per Exchange ApplicationAccessPolicy,
      damit die App nicht aus anderen Postfächern senden kann
    - Gibt am Ende alle Werte aus, die in Supabase als Edge-Function-Secrets eingetragen werden
    Wiederholbar: vorhandene App/Gruppe/Richtlinie werden wiederverwendet, es wird nur ein neuer Schlüssel erzeugt.

.PARAMETER Absender
    Postfach, aus dem gesendet wird, z. B. info@sicher-tl.de (Benutzer- oder freigegebenes Postfach, muss existieren)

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
# Module
# ---------------------------------------------------------------------------
foreach ($m in 'Microsoft.Graph.Authentication','Microsoft.Graph.Applications','ExchangeOnlineManagement') {
    if (-not (Get-Module -ListAvailable -Name $m)) {
        Write-Host "Installiere $m ..." -ForegroundColor Yellow
        Install-Module $m -Scope CurrentUser -Force -AllowClobber
    }
    Import-Module $m
}

# ---------------------------------------------------------------------------
# 1. Entra-App mit Mail.Send
# ---------------------------------------------------------------------------
Connect-MgGraph -TenantId $TenantDomain -Scopes 'Application.ReadWrite.All','AppRoleAssignment.ReadWrite.All' -NoWelcome
$ctx = Get-MgContext
Write-Host "Angemeldet als $($ctx.Account) im Tenant $($ctx.TenantId)" -ForegroundColor Green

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

# Administratorzustimmung (App-Rolle zuweisen)
$vorhanden = Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -All |
    Where-Object { $_.AppRoleId -eq $mailSend.Id -and $_.ResourceId -eq $graphSp.Id }
if (-not $vorhanden) {
    New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -PrincipalId $sp.Id `
        -ResourceId $graphSp.Id -AppRoleId $mailSend.Id | Out-Null
    Write-Host "Administratorzustimmung für Mail.Send erteilt." -ForegroundColor Green
}

# Alte Schlüssel dieser App entfernen (z. B. aus abgebrochenen Läufen), dann neuen erzeugen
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
# 2. Exchange: App darf NUR aus dem Absender-Postfach senden
# ---------------------------------------------------------------------------
Connect-ExchangeOnline -ShowBanner:$false -DisableWAM

if (-not (Get-EXOMailbox -Identity $Absender -ErrorAction SilentlyContinue)) {
    throw "Postfach $Absender existiert nicht. Bitte zuerst anlegen (z. B. als freigegebenes Postfach)."
}

$gruppe = Get-DistributionGroup -Identity $GruppenName -ErrorAction SilentlyContinue
if (-not $gruppe) {
    $alias = ($GruppenName -replace '[^A-Za-z0-9]', '').ToLower()
    $gruppe = New-DistributionGroup -Name $GruppenName -Alias $alias -Type Security -Members $Absender
    Set-DistributionGroup -Identity $gruppe.Identity -HiddenFromAddressListsEnabled $true
    Write-Host "Sicherheitsgruppe '$GruppenName' angelegt." -ForegroundColor Green
} elseif (-not (Get-DistributionGroupMember -Identity $GruppenName | Where-Object { $_.PrimarySmtpAddress -eq $Absender })) {
    Add-DistributionGroupMember -Identity $GruppenName -Member $Absender
}

$policy = Get-ApplicationAccessPolicy -ErrorAction SilentlyContinue | Where-Object { $_.AppId -eq $app.AppId }
if (-not $policy) {
    New-ApplicationAccessPolicy -AppId $app.AppId -PolicyScopeGroupId $gruppe.PrimarySmtpAddress `
        -AccessRight RestrictAccess -Description 'STL Webseite: Mailversand nur aus Absender-Postfach' | Out-Null
    Write-Host "Zugriffsrichtlinie angelegt (kann bis zu 30 Minuten brauchen, bis sie greift)." -ForegroundColor Green
}

$test = Test-ApplicationAccessPolicy -Identity $Absender -AppId $app.AppId
Write-Host "Test für $Absender : $($test.AccessCheckResult)" -ForegroundColor Yellow

Disconnect-ExchangeOnline -Confirm:$false
Disconnect-MgGraph | Out-Null

# ---------------------------------------------------------------------------
# Ausgabe für Supabase
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "======= In Supabase → Edge Functions → Secrets eintragen =======" -ForegroundColor Yellow
Write-Host "GRAPH_TENANT_ID      $($ctx.TenantId)"
Write-Host "GRAPH_CLIENT_ID      $($app.AppId)"
Write-Host "GRAPH_CLIENT_SECRET  $($secret.SecretText)"
Write-Host "MAIL_FROM            $Absender"
Write-Host ""
Write-Host "Den GRAPH_CLIENT_SECRET nur dort eintragen, nicht per Mail/Chat weitergeben." -ForegroundColor Red

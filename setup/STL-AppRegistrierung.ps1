<#
.SYNOPSIS
    Legt die Entra-ID-App-Registrierung für die STL-Web-App an (Anmeldung + Zugriff auf SharePoint).

.DESCRIPTION
    - Erstellt die App "STL Verwaltung Web-App" (Single-Page-Anwendung, nur eigener Tenant)
    - Umleitungs-URIs: GitHub-Pages-Adresse + http://localhost:8080/ zum lokalen Testen
    - Delegierte Graph-Berechtigungen: Sites.ReadWrite.All, User.Read
    - Erteilt die Administratorzustimmung für den Tenant
    - Optional: Nur ausgewählte Benutzer (z. B. Mohammed und Aiman) dürfen sich anmelden
    Wiederholbar: Ist die App schon vorhanden, werden Umleitungs-URIs ergänzt.

.PARAMETER RedirectUri
    Adresse der Web-App, z. B. https://mohammedbabat.github.io/STL/

.PARAMETER Users
    UPNs der Benutzer, die die App verwenden dürfen. Leer = alle Benutzer des Tenants.

.EXAMPLE
    .\STL-AppRegistrierung.ps1 -RedirectUri "https://mohammedbabat.github.io/STL/" -Users "mohammed@stltransport.de","aiman@stltransport.de"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RedirectUri,
    [string]$TenantId,
    [string]$AppName = 'STL Verwaltung Web-App',
    [string[]]$Users = @()
)

$ErrorActionPreference = 'Stop'

foreach ($m in 'Microsoft.Graph.Authentication','Microsoft.Graph.Applications','Microsoft.Graph.Users','Microsoft.Graph.Identity.SignIns') {
    if (-not (Get-Module -ListAvailable -Name $m)) {
        Write-Host "Installiere $m ..." -ForegroundColor Yellow
        Install-Module $m -Scope CurrentUser -Force -AllowClobber
    }
    Import-Module $m
}

$scopes = 'Application.ReadWrite.All','DelegatedPermissionGrant.ReadWrite.All','AppRoleAssignment.ReadWrite.All','User.Read.All'
if ($TenantId) { Connect-MgGraph -Scopes $scopes -TenantId $TenantId -NoWelcome }
else           { Connect-MgGraph -Scopes $scopes -NoWelcome }
$ctx = Get-MgContext
Write-Host "Angemeldet als $($ctx.Account) im Tenant $($ctx.TenantId)" -ForegroundColor Green

# Microsoft Graph Service Principal + Berechtigungs-IDs
$graphAppId = '00000003-0000-0000-c000-000000000000'
$graphSp    = Get-MgServicePrincipal -Filter "appId eq '$graphAppId'"
$wanted     = 'Sites.ReadWrite.All','User.Read'
$access     = foreach ($w in $wanted) {
    $s = $graphSp.Oauth2PermissionScopes | Where-Object { $_.Value -eq $w }
    if (-not $s) { throw "Berechtigung $w nicht gefunden." }
    @{ Id = $s.Id; Type = 'Scope' }
}

if (-not $RedirectUri.EndsWith('/')) { $RedirectUri += '/' }
$redirects = @($RedirectUri, 'http://localhost:8080/')

# App anlegen oder aktualisieren
$app = Get-MgApplication -Filter "displayName eq '$AppName'" | Select-Object -First 1
if (-not $app) {
    $app = New-MgApplication -DisplayName $AppName -SignInAudience 'AzureADMyOrg' `
        -Spa @{ RedirectUris = $redirects } `
        -RequiredResourceAccess @(@{ ResourceAppId = $graphAppId; ResourceAccess = @($access) })
    Write-Host "App-Registrierung '$AppName' angelegt." -ForegroundColor Green
} else {
    $all = @($app.Spa.RedirectUris) + $redirects | Where-Object { $_ } | Select-Object -Unique
    Update-MgApplication -ApplicationId $app.Id -Spa @{ RedirectUris = @($all) } `
        -RequiredResourceAccess @(@{ ResourceAppId = $graphAppId; ResourceAccess = @($access) })
    Write-Host "App-Registrierung '$AppName' aktualisiert." -ForegroundColor Green
}

# Service Principal (Unternehmensanwendung)
$sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'" | Select-Object -First 1
if (-not $sp) {
    $sp = New-MgServicePrincipal -AppId $app.AppId
    Start-Sleep -Seconds 5
}

# Administratorzustimmung für den gesamten Tenant
$grant = Get-MgOauth2PermissionGrant -Filter "clientId eq '$($sp.Id)' and resourceId eq '$($graphSp.Id)'" | Select-Object -First 1
$scopeString = $wanted -join ' '
if (-not $grant) {
    New-MgOauth2PermissionGrant -BodyParameter @{
        clientId    = $sp.Id
        consentType = 'AllPrincipals'
        resourceId  = $graphSp.Id
        scope       = $scopeString
    } | Out-Null
    Write-Host "Administratorzustimmung erteilt ($scopeString)." -ForegroundColor Green
} elseif ($grant.Scope -ne $scopeString) {
    Update-MgOauth2PermissionGrant -OAuth2PermissionGrantId $grant.Id -BodyParameter @{ scope = $scopeString }
    Write-Host "Administratorzustimmung aktualisiert." -ForegroundColor Green
}

# Zugriff auf bestimmte Benutzer einschränken
if ($Users.Count -gt 0) {
    Update-MgServicePrincipal -ServicePrincipalId $sp.Id -AppRoleAssignmentRequired:$true
    $existing = Get-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $sp.Id -All
    foreach ($upn in $Users) {
        $u = Get-MgUser -UserId $upn
        if ($existing | Where-Object { $_.PrincipalId -eq $u.Id }) {
            Write-Host "  $upn hat bereits Zugriff." -ForegroundColor DarkGray
            continue
        }
        New-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $sp.Id -BodyParameter @{
            principalId = $u.Id
            resourceId  = $sp.Id
            appRoleId   = [guid]::Empty.ToString()
        } | Out-Null
        Write-Host "  $upn darf die App verwenden." -ForegroundColor Green
    }
}

Write-Host ""
Write-Host "==================== Werte für die Web-App ====================" -ForegroundColor Yellow
Write-Host "Tenant-ID : $($ctx.TenantId)"
Write-Host "Client-ID : $($app.AppId)"
Write-Host "Redirects : $($redirects -join ', ')"
Write-Host ""
Write-Host "In index.html unter DEFAULT_CONFIG eintragen:" -ForegroundColor Yellow
Write-Host @"
const DEFAULT_CONFIG = {
  mode: 'sharepoint',
  tenantId: '$($ctx.TenantId)',
  clientId: '$($app.AppId)',
  siteUrl: 'https://<TENANT>.sharepoint.com/sites/STL-Verwaltung'
};
"@

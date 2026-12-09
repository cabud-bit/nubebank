# =====================================================================
#  Token OIDC de un usuario de PRUEBA del realm nubebank (laboratorios)
# =====================================================================
# Saca la contraseña de Vault (dev/keycloak/usuarios-prueba) con el token de
# operador, pide un access_token a Keycloak con el cliente pruebas-cli
# (password grant: SOLO para pruebas en dev) y lo escribe en la salida.
# La contraseña nunca se imprime ni queda en el historial.
#
# Uso:   $tok = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 valentina
#        curl.exe -sk -H "Authorization: Bearer $tok" https://api-nubebank-dev.apps-crc.testing/api/cuentas
# Usuarios: valentina | matias | eva.ejecutiva     (el token dura 5 min)
#Requires -Version 7
# (PowerShell 7 / pwsh: -SkipCertificateCheck no existe en Windows PowerShell 5.1)
param(
    [Parameter(Mandatory)][ValidateSet("valentina", "matias", "eva.ejecutiva")][string]$Usuario,
    [string]$Url = "https://api-nubebank-dev.apps-crc.testing"
)
$ErrorActionPreference = "Stop"
$campo = @{ "valentina" = "PASS_VALENTINA"; "matias" = "PASS_MATIAS"; "eva.ejecutiva" = "PASS_EVA" }[$Usuario]

$vault = & "$PSScriptRoot\vault-token.ps1"
$pass = $vault | oc exec -i -n nubebank-vault vault-0 -- sh -c "VAULT_TOKEN=`$(tr -d '\r\n'); export VAULT_TOKEN; vault kv get -mount=nubebank -field=$campo dev/keycloak/usuarios-prueba"
if ($LASTEXITCODE -ne 0 -or -not $pass) { throw "No pude leer la contraseña de $Usuario en Vault (¿sellado? -> vault-abrir.ps1)" }

# Invoke-RestMethod: la contraseña va en el cuerpo de la petición, no en
# argumentos de un proceso (no aparece en la lista de procesos).
$r = Invoke-RestMethod -Method Post -SkipCertificateCheck "$Url/auth/realms/nubebank/protocol/openid-connect/token" -Body @{
    grant_type = "password"; client_id = "pruebas-cli"; username = $Usuario; password = "$pass".Trim()
}
if (-not $r.access_token) { throw "Keycloak no devolvió token para $Usuario" }
$r.access_token

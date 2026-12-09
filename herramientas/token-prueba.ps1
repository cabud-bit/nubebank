# =====================================================================
#  Token OIDC de un usuario de PRUEBA del realm nubebank (laboratorios)
# =====================================================================
# Saca la contraseña de Vault (dev/keycloak/usuarios-prueba) con el token de
# operador, pide un access_token a Keycloak con el cliente pruebas-cli
# (password grant: SOLO para pruebas en dev) y lo escribe en la salida.
# La contraseña nunca se imprime ni queda en el historial.
# Funciona en Windows PowerShell 5.1 y en PowerShell 7.
#
# Uso:   $tok = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 valentina
#        curl.exe -sk -H "Authorization: Bearer $tok" https://api-nubebank-dev.apps-crc.testing/api/cuentas
# Usuarios: valentina | matias | eva.ejecutiva     (el token dura 5 min)
param(
    [Parameter(Mandatory)][ValidateSet("valentina", "matias", "eva.ejecutiva")][string]$Usuario,
    [string]$Url = "https://api-nubebank-dev.apps-crc.testing"
)
$ErrorActionPreference = "Stop"
$campo = @{ "valentina" = "PASS_VALENTINA"; "matias" = "PASS_MATIAS"; "eva.ejecutiva" = "PASS_EVA" }[$Usuario]

# Token de Vault por stdin. tr deja solo los caracteres de un token (hvs.xxx):
# quita el "\r\n" y el BOM que añade Windows PowerShell 5.1 (ver vault-token.ps1).
$vault = & "$PSScriptRoot\vault-token.ps1"
$pass = $vault | oc exec -i -n nubebank-vault vault-0 -- sh -c "VAULT_TOKEN=`$(tr -cd A-Za-z0-9._-); export VAULT_TOKEN; vault kv get -mount=nubebank -field=$campo dev/keycloak/usuarios-prueba"
if ($LASTEXITCODE -ne 0 -or -not $pass) { throw "No pude leer la contraseña de $Usuario en Vault (¿sellado? -> vault-abrir.ps1)" }

# curl.exe en vez de Invoke-RestMethod: en 5.1 no hay -SkipCertificateCheck
# (el certificado del router lo firma la CA del laboratorio). La contraseña va
# en un archivo temporal ("password@archivo"), no como argumento: así no
# aparece en la lista de procesos. El archivo se borra al terminar.
$tmp = [System.IO.Path]::GetTempFileName()
try {
    [System.IO.File]::WriteAllText($tmp, "$pass".Trim())   # sin BOM ni salto de línea
    $json = curl.exe -sk "$Url/auth/realms/nubebank/protocol/openid-connect/token" `
        --data-urlencode grant_type=password --data-urlencode client_id=pruebas-cli `
        --data-urlencode "username=$Usuario" --data-urlencode "password@$tmp"
} finally {
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
}
$tok = ("$json" | ConvertFrom-Json).access_token
if (-not $tok) { throw "Keycloak no devolvió token para $Usuario" }
$tok

# =====================================================================
#  Abre (unseal) Vault después de reiniciar el CRC
# =====================================================================
# Vault arranca SELLADO cada vez que se reinicia su pod: no puede descifrar
# nada hasta recibir 3 de las 5 llaves de apertura (Shamir).
# Mientras está sellado, External Secrets no puede refrescar secretos, pero
# los Secrets ya creados en Kubernetes SIGUEN funcionando (las apps no caen).
#
# Las llaves están FUERA del repositorio, en:
#   C:\Users\carlos\Claude\Openshift\secretos\vault-llaves.json
# ¡Nunca subirlas a Git! En un banco cada llave la custodia una persona distinta
# (o se usa auto-unseal con un HSM / KMS y no hay llaves en ningún PC).
#
# Uso:   .\herramientas\vault-abrir.ps1
param(
    [string]$Llaves = "$PSScriptRoot\..\..\secretos\vault-llaves.json"
)
$ErrorActionPreference = "Stop"
if (-not (Test-Path $Llaves)) { throw "No encuentro el archivo de llaves: $Llaves" }
# "vault status" sale con 2 cuando está sellado y oc lo anuncia por stderr
# ("command terminated with exit code 2"). Con "Stop", Windows PowerShell
# convierte esa línea en error terminante: se lee con "Continue".
function Get-EstadoVault {
    $ErrorActionPreference = "Continue"
    $salida = oc exec -n nubebank-vault vault-0 -- vault status -format=json 2>$null
    if ($LASTEXITCODE -notin 0, 2) { throw "No se pudo consultar vault-0 (código $LASTEXITCODE)." }
    return ($salida | Out-String | ConvertFrom-Json)
}

$estado = Get-EstadoVault
if (-not $estado.sealed) { Write-Host "Vault ya está abierto." -ForegroundColor Green; return }

$json = Get-Content $Llaves -Raw | ConvertFrom-Json
$umbral = $json.unseal_threshold
Write-Host "Vault sellado. Aplicando $umbral de $($json.unseal_shares) llaves..."
foreach ($llave in ($json.unseal_keys_b64 | Select-Object -First $umbral)) {
    # La llave va por stdin (key=-), no como argumento: así no queda en la
    # lista de procesos ni en el historial. ("vault operator unseal -" NO lee
    # stdin: tomaría "-" como llave; "vault write ... key=-" sí lo lee.)
    # PowerShell ensucia lo que pasa por la tubería: añade "\r\n" y Windows
    # PowerShell 5.1 además antepone un BOM UTF-8 (EF BB BF). Por eso tr deja
    # pasar solo caracteres base64. Va sin comillas dentro del comando: 5.1
    # destroza las comillas dobles anidadas al llamar a programas nativos.
    $llave | oc exec -i -n nubebank-vault vault-0 -- sh -c 'tr -cd A-Za-z0-9+/= | vault write -format=json sys/unseal key=-' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Vault rechazó una llave." }
}
$estado = Get-EstadoVault
if ($estado.sealed) { throw "Vault sigue sellado: revisa las llaves." }
Write-Host "Vault abierto." -ForegroundColor Green

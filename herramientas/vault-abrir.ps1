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
$estado = oc exec -n nubebank-vault vault-0 -- vault status -format=json 2>$null | ConvertFrom-Json
if (-not $estado.sealed) { Write-Host "Vault ya está abierto." -ForegroundColor Green; return }

$json = Get-Content $Llaves -Raw | ConvertFrom-Json
$umbral = $json.unseal_threshold
Write-Host "Vault sellado. Aplicando $umbral de $($json.unseal_shares) llaves..."
foreach ($llave in ($json.unseal_keys_b64 | Select-Object -First $umbral)) {
    # La llave va por stdin (key=-), no como argumento: así no queda en la
    # lista de procesos ni en el historial. ("vault operator unseal -" NO lee
    # stdin: tomaría "-" como llave; "vault write ... key=-" sí lo lee.)
    # PowerShell añade "\r\n" al pasarla por la tubería: se quita con tr.
    $llave | oc exec -i -n nubebank-vault vault-0 -- sh -c 'tr -d "\r\n" | vault write -format=json sys/unseal key=-' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Vault rechazó una llave." }
}
$estado = oc exec -n nubebank-vault vault-0 -- vault status -format=json 2>$null | ConvertFrom-Json
if ($estado.sealed) { throw "Vault sigue sellado: revisa las llaves." }
Write-Host "Vault abierto." -ForegroundColor Green

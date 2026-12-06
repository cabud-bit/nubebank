# =====================================================================
#  Arranca el CRC (si hace falta), espera al clúster y abre Vault
# =====================================================================
# Pensado para el inicio del día. Decide según "crc status":
#
#   VM parada                        -> crc start
#   VM en marcha + OpenShift Running -> no toca nada
#   VM en marcha + OpenShift caído   -> crc stop + crc start
#     (pasa tras SUSPENDER el PC: la VM se congela, al reanudar su reloj
#      salta horas y el daemon de red de CRC se relanza y pierde la
#      conexión con la VM. Solo un arranque limpio lo arregla.)
#
# Después espera a que la API y el pod de Vault respondan, abre Vault
# (vault-abrir.ps1), reengancha al mesh los pods que ztunnel perdió al
# reiniciarse (mesh-reenganchar.ps1) y muestra un resumen de lo que no está sano.
#
# Uso:   .\herramientas\crc-arrancar.ps1            # automático
#        .\herramientas\crc-arrancar.ps1 -Forzar    # stop + start siempre
param(
    [switch]$Forzar,
    [int]$EsperaMaxMin = 15
)
$ErrorActionPreference = "Stop"

function Get-EstadoCrc {
    $j = crc status -o json 2>$null | ConvertFrom-Json
    if (-not $j) { return [pscustomobject]@{ crcStatus = "Desconocido"; openshiftStatus = "Desconocido" } }
    return $j
}

function Wait-Condicion([string]$Que, [scriptblock]$Prueba) {
    $limite = (Get-Date).AddMinutes($EsperaMaxMin)
    Write-Host "Esperando: $Que " -NoNewline
    while ((Get-Date) -lt $limite) {
        if (& $Prueba) { Write-Host " listo." -ForegroundColor Green; return }
        Write-Host "." -NoNewline
        Start-Sleep -Seconds 10
    }
    Write-Host ""
    throw "Tiempo agotado ($EsperaMaxMin min) esperando: $Que"
}

# --- 1. Decidir qué hacer con la VM ---------------------------------
$estado = Get-EstadoCrc
Write-Host "CRC: VM=$($estado.crcStatus)  OpenShift=$($estado.openshiftStatus)"

$vmEnMarcha = $estado.crcStatus -eq "Running"
$clusterOk  = $estado.openshiftStatus -in @("Running", "Degraded", "Starting")

if ($vmEnMarcha -and ($Forzar -or -not $clusterOk)) {
    Write-Host "Reiniciando el CRC (stop + start)..." -ForegroundColor Yellow
    crc stop
    if ($LASTEXITCODE -ne 0) { throw "crc stop falló." }
    $vmEnMarcha = $false
}
if (-not $vmEnMarcha) {
    Write-Host "Arrancando el CRC (tarda varios minutos)..." -ForegroundColor Yellow
    crc start
    if ($LASTEXITCODE -ne 0) { throw "crc start falló." }
} else {
    Write-Host "El CRC ya estaba sano: no se reinicia." -ForegroundColor Green
}

# --- 2. Usar el kubeconfig de admin del CRC -------------------------
# (el ~/.kube/config a veces queda vacío o con la sesión caducada:
#  OAuth cierra sesiones a los 15 min de inactividad)
$kubeconfigAntes = $env:KUBECONFIG
$env:KUBECONFIG = "$HOME\.crc\machines\crc\kubeconfig"
try {
    # --- 3. Esperar a la API y a Vault ------------------------------
    Wait-Condicion "API de OpenShift" {
        (oc get --raw /readyz 2>$null) -eq "ok"
    }
    # "vault status" sale con 0 (abierto) o 2 (sellado): ambos significan
    # que el contenedor responde. Cualquier otro código = aún no está.
    Wait-Condicion "pod vault-0" {
        oc exec -n nubebank-vault vault-0 -- vault status *> $null
        $LASTEXITCODE -in 0, 2
    }

    # --- 4. Abrir Vault -----------------------------------------------
    & "$PSScriptRoot\vault-abrir.ps1"

    # --- 5. Mesh: reenganchar los pods que ztunnel perdió al reiniciarse --
    # Tras un reinicio del CRC, los pods anteriores a ztunnel rechazan
    # conexiones nuevas (banco en 502). Ver herramientas/mesh-reenganchar.ps1.
    Wait-Condicion "ztunnel listo" {
        $z = oc get pods -n ztunnel -l app=ztunnel -o jsonpath='{.items[*].status.containerStatuses[0].ready}' 2>$null
        $z -and ($z -notmatch 'false')
    }
    & "$PSScriptRoot\mesh-reenganchar.ps1" -Reparar

    # --- 6. Resumen de salud ------------------------------------------
    Write-Host "`nPods no sanos en los proyectos nubebank-* (pueden tardar unos minutos más):"
    $pods = oc get pods -A -o json | ConvertFrom-Json
    $malos = $pods.items | Where-Object {
        $_.metadata.namespace -like "nubebank-*" -and
        $_.status.phase -notin @("Running", "Succeeded")
    }
    if ($malos) {
        $malos | ForEach-Object { "  {0}/{1}: {2}" -f $_.metadata.namespace, $_.metadata.name, $_.status.phase }
    } else {
        Write-Host "  ninguno" -ForegroundColor Green
    }
    Write-Host "`nListo. Para tu propia sesión de oc: oc login --web https://api.crc.testing:6443 (Keycloak, realm operaciones)."
    Write-Host "Si Keycloak no responde: plataforma/iam/RUNBOOK-ACCESO-EMERGENCIA.md"
}
finally {
    $env:KUBECONFIG = $kubeconfigAntes
}

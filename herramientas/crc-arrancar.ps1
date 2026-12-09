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
    # Las pruebas llaman a comandos nativos (oc) que escriben en stderr y
    # salen con código distinto de 0 mientras algo aún no está listo. Con
    # "Stop", Windows PowerShell convierte esa línea de stderr redirigida en
    # un error terminante y aborta el script. Aquí un fallo = "todavía no".
    $ErrorActionPreference = "Continue"
    $limite = (Get-Date).AddMinutes($EsperaMaxMin)
    Write-Host "Esperando: $Que " -NoNewline
    while ((Get-Date) -lt $limite) {
        $ok = $false
        try { $ok = [bool](& $Prueba) } catch { $ok = $false }
        if ($ok) { Write-Host " listo." -ForegroundColor Green; return }
        Write-Host "." -NoNewline
        Start-Sleep -Seconds 10
    }
    Write-Host ""
    throw "Tiempo agotado ($EsperaMaxMin min) esperando: $Que"
}

# --- 0. Proteger el kubeconfig interno del CRC ----------------------
# "crc stop"/"crc start" limpian las entradas del CRC del kubeconfig al que
# apunte $env:KUBECONFIG. Si apunta al INTERNO (~/.crc/machines/crc/kubeconfig)
# lo dejan vacío y el siguiente "crc start" falla con:
#   "Not able to get user CA: admin user is not found in kubeconfig"
# Por eso: (a) los comandos crc corren sin KUBECONFIG, (b) si el interno está
# vacío se restaura, y (c) oc usa una copia propia: ~/.kube/crc-admin.
$kcInterno = "$HOME\.crc\machines\crc\kubeconfig"
$kcAdmin   = "$HOME\.kube\crc-admin"
$kubeconfigAntes = $env:KUBECONFIG
$env:KUBECONFIG = $null

function Test-TieneAdmin([string]$Ruta) {
    Select-String -Path $Ruta -Pattern '^\s*-?\s*name:\s*admin\s*$' -Quiet -ErrorAction SilentlyContinue
}
if ((Test-Path $kcInterno) -and -not (Test-TieneAdmin $kcInterno)) {
    if (Test-TieneAdmin $kcAdmin) {
        # Copia buena de un arranque anterior: mismo certificado que el clúster ya acepta.
        Write-Host "Kubeconfig interno del CRC vacío: restaurándolo desde $kcAdmin" -ForegroundColor Yellow
        Copy-Item $kcAdmin $kcInterno -Force
    } else {
        # Sin copia buena: se aparta el archivo. Si NO existe, "crc start" emite
        # un certificado de admin nuevo y sube su CA al clúster (si existe, lo
        # reutiliza tal cual). NO copiar el del bundle (~/.crc/cache): su CA ya
        # no es la del clúster y "oc" daría Unauthorized. Requiere stop + start.
        Write-Host "Kubeconfig interno del CRC vacío: se aparta para que crc start lo regenere." -ForegroundColor Yellow
        Move-Item $kcInterno "$kcInterno.vacio-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
        $Forzar = $true
    }
}

# --- 1. Decidir qué hacer con la VM ---------------------------------
$estado = Get-EstadoCrc
Write-Host "CRC: VM=$($estado.crcStatus)  OpenShift=$($estado.openshiftStatus)"

$vmEnMarcha = $estado.crcStatus -eq "Running"
$clusterOk  = $estado.openshiftStatus -in @("Running", "Degraded", "Starting")

if ($vmEnMarcha -and ($Forzar -or -not $clusterOk)) {
    Write-Host "Reiniciando el CRC (stop + start)..." -ForegroundColor Yellow
    crc stop
    if ($LASTEXITCODE -ne 0) { $env:KUBECONFIG = $kubeconfigAntes; throw "crc stop falló." }
    $vmEnMarcha = $false
}
if (-not $vmEnMarcha) {
    Write-Host "Arrancando el CRC (tarda varios minutos)..." -ForegroundColor Yellow
    crc start
    if ($LASTEXITCODE -ne 0) { $env:KUBECONFIG = $kubeconfigAntes; throw "crc start falló." }
} else {
    Write-Host "El CRC ya estaba sano: no se reinicia." -ForegroundColor Green
}

# --- 2. Usar una COPIA del kubeconfig de admin del CRC --------------
# (el ~/.kube/config a veces queda vacío o con la sesión caducada:
#  OAuth cierra sesiones a los 15 min de inactividad)
# Copia en ~/.kube/crc-admin: si alguien hace "crc stop" con ella en
# $env:KUBECONFIG, se vacía la copia, no el archivo del que depende el CRC.
New-Item -ItemType Directory -Force (Split-Path $kcAdmin) | Out-Null
Copy-Item $kcInterno $kcAdmin -Force
$env:KUBECONFIG = $kcAdmin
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

    # --- 5b. Repetir el backup de cuentas si falló al arrancar ----------
    # El CronJob es a las 03:00; con el CRC apagado, Kubernetes lo lanza
    # nada más arrancar el nodo, cuando postgresql-cuentas aún es anterior a
    # ztunnel y rechaza conexiones: los 3 intentos fallan por tiempo (5 min
    # cada uno). Ahora que el mesh está reenganchado, se repite.
    # Se mira el job más reciente "backup-cuentas-*" (los del CronJob y los
    # reintentos de aquí): si falló, se lanza otro; si sigue en curso, nada.
    $jobs = (oc get jobs -n nubebank-dev -o json | ConvertFrom-Json).items |
        Where-Object { $_.metadata.name -like "backup-cuentas-*" } |
        Sort-Object { [datetime]$_.metadata.creationTimestamp }
    $ultimo = $jobs | Select-Object -Last 1
    $fallo = $ultimo -and ($ultimo.status.conditions | Where-Object { $_.type -eq "Failed" -and $_.status -eq "True" })
    if ($fallo) {
        $nombre = "backup-cuentas-reintento-$(Get-Date -Format 'yyyyMMdd-HHmm')"
        Write-Host "`nEl último backup de cuentas ($($ultimo.metadata.name)) falló: lanzando $nombre..." -ForegroundColor Yellow
        oc create job $nombre --from=cronjob/backup-cuentas -n nubebank-dev
        if ($LASTEXITCODE -eq 0) {
            oc wait "job/$nombre" -n nubebank-dev --for=condition=complete --timeout=15m
            if ($LASTEXITCODE -eq 0) {
                Write-Host "  Backup de cuentas OK." -ForegroundColor Green
            } else {
                Write-Host "  El backup no terminó bien: oc logs job/$nombre -n nubebank-dev" -ForegroundColor Red
            }
        } else {
            Write-Host "  No pude crear el job de backup." -ForegroundColor Red
        }
    }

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
    # --- 7. Keycloak alcanzable desde Windows ---------------------------
    # La consola y "oc login --web" pasan por Keycloak (sso.apps-crc.testing).
    # CRC solo mete en el hosts las Routes con spec.host; las sso-* usan
    # subdomain, y "crc start" reescribe su sección del hosts: si la entrada
    # quedó dentro, desaparece y la consola da ERR_NAME_NOT_RESOLVED.
    $hosts = Get-Content "$env:windir\System32\drivers\etc\hosts" -ErrorAction SilentlyContinue
    if (-not ($hosts | Where-Object { $_ -match '^\s*127\.0\.0\.1\s.*\bsso\.apps-crc\.testing\b' })) {
        Write-Host "`nAVISO: falta sso.apps-crc.testing en el hosts: la consola no podrá iniciar sesión." -ForegroundColor Red
        Write-Host "  En PowerShell como administrador (queda fuera de la sección de CRC):"
        Write-Host ('  Add-Content -Path C:\Windows\System32\drivers\etc\hosts -Value "`r`n127.0.0.1        sso.apps-crc.testing"')
    }

    Write-Host "`nListo. Para tu propia sesión de oc: oc login --web https://api.crc.testing:6443 (Keycloak, realm operaciones)."
    Write-Host "Si Keycloak no responde: plataforma/iam/RUNBOOK-ACCESO-EMERGENCIA.md"
}
finally {
    $env:KUBECONFIG = $kubeconfigAntes
}

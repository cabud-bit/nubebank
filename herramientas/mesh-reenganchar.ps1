# =====================================================================
#  Reengancha al mesh (ambient) los pods que quedaron fuera tras reiniciar ztunnel
# =====================================================================
# EL FALLO (visto el 2026-12-06, tras reiniciar el CRC):
#   ztunnel (el proxy del mesh en cada nodo) abre DENTRO de cada pod la escucha
#   HBONE (puerto 15008). Si ztunnel se reinicia, istio-cni le reenvía los pods
#   existentes; a los que no puede reabrir el espacio de red los manda como
#   "pod keep" y ztunnel NO recrea su escucha. Resultado: esos pods siguen
#   "Running" y sanos para Kubernetes, pero RECHAZAN toda conexión nueva del mesh:
#     ztunnel: error="io error: Connection refused (os error 111)" ... :15008
#   Las conexiones ya abiertas (pools de BD) siguen vivas un rato, así que el
#   fallo aparece a trozos: el gateway da 502, los backups no conectan...
#
# DETECCIÓN: un pod de un proyecto ambient que arrancó ANTES que el ztunnel de
# su nodo está afectado (los posteriores se registraron bien).
#
# ARREGLO: recrear esos pods, en orden:
#   1) bases de datos (app.kubernetes.io/component=base-de-datos), una a una,
#      esperando a que estén listas;
#   2) el resto (APIs, consumidores, gateway), con "rollout restart": con 2
#      réplicas no hay corte.
#   Si se reinician primero los servicios, abren conexiones nuevas contra BD
#   que todavía no las aceptan.
#   Los datos no se tocan (están en volúmenes). Argo CD no lo revierte: la marca
#   restartedAt no está en Git y no cuenta como diferencia.
#
# Uso:   .\herramientas\mesh-reenganchar.ps1            # solo informa
#        .\herramientas\mesh-reenganchar.ps1 -Reparar   # informa y recrea
# (Usa el KUBECONFIG actual: hace falta poder reiniciar Deployments/StatefulSets.)
param(
    [switch]$Reparar,
    [int]$EsperaSeg = 300
)
$ErrorActionPreference = "Stop"

function Get-Json([string[]]$OcArgs) {
    $salida = oc @OcArgs -o json
    if ($LASTEXITCODE -ne 0) { throw "oc $($OcArgs -join ' ') falló." }
    return ($salida | Out-String | ConvertFrom-Json)
}

# --- 1. Cuándo arrancó ztunnel en cada nodo ---------------------------
$zt = (Get-Json @("get", "pods", "-A", "-l", "app=ztunnel")).items
if (-not $zt) { Write-Host "Mesh: no hay ztunnel (¿sin modo ambient?). Nada que revisar."; return }
$arranqueZt = @{}
foreach ($z in $zt) {
    $c = $z.status.containerStatuses | Select-Object -First 1
    if (-not $c.ready) { throw "ztunnel $($z.metadata.name) en $($z.spec.nodeName) aún no está listo: repetir en un minuto." }
    $arranqueZt[$z.spec.nodeName] = [datetime]$c.state.running.startedAt
}

# --- 2. Pods de proyectos ambient que arrancaron antes que su ztunnel --
$proyectos = (Get-Json @("get", "ns", "-l", "istio.io/dataplane-mode=ambient")).items.metadata.name
$afectados = @()
foreach ($ns in $proyectos) {
    $pods = (Get-Json @("get", "pods", "-n", $ns)).items | Where-Object {
        $_.status.phase -eq "Running" -and
        $_.metadata.labels.'istio.io/dataplane-mode' -ne "none" -and
        $arranqueZt.ContainsKey($_.spec.nodeName) -and
        ([datetime]$_.status.startTime) -lt $arranqueZt[$_.spec.nodeName]
    }
    if (-not $pods) { continue }
    $rs = (Get-Json @("get", "replicasets", "-n", $ns)).items
    foreach ($p in $pods) {
        # Dueño "de verdad": Pod -> ReplicaSet -> Deployment, o Pod -> StatefulSet.
        $o = $p.metadata.ownerReferences | Select-Object -First 1
        $tipo = $o.kind; $nombre = $o.name
        if ($tipo -eq "ReplicaSet") {
            $d = ($rs | Where-Object { $_.metadata.name -eq $nombre }).metadata.ownerReferences | Select-Object -First 1
            if ($d) { $tipo = $d.kind; $nombre = $d.name }
        }
        $afectados += [pscustomobject]@{
            Ns = $ns; Pod = $p.metadata.name; Tipo = $tipo; Dueño = $nombre
            BD = $p.metadata.labels.'app.kubernetes.io/component' -eq "base-de-datos"
        }
    }
}

$nodos = ($arranqueZt.GetEnumerator() | ForEach-Object { "$($_.Key) $($_.Value.ToUniversalTime().ToString('u'))" }) -join ", "
if (-not $afectados) { Write-Host "Mesh: todos los pods se registraron después del arranque de ztunnel ($nodos). OK." -ForegroundColor Green; return }

Write-Host "Mesh: $($afectados.Count) pods arrancaron ANTES que ztunnel ($nodos) y rechazan conexiones nuevas:" -ForegroundColor Yellow
$afectados | Sort-Object { -not $_.BD }, Ns, Pod | ForEach-Object {
    "  {0}/{1}  ({2} {3}{4})" -f $_.Ns, $_.Pod, $_.Tipo, $_.Dueño, $(if ($_.BD) { ", base de datos" } else { "" })
}

if (-not $Reparar) { Write-Host "`nPara recrearlos: .\herramientas\mesh-reenganchar.ps1 -Reparar"; return }

# --- 3. Recrear: primero las BD (una a una), luego el resto -----------
# Una entrada por Deployment/StatefulSet (sus 2 réplicas se reinician juntas).
$unidades = $afectados | Where-Object { $_.Tipo -in "Deployment", "StatefulSet" } |
    Group-Object Ns, Tipo, Dueño | ForEach-Object { $_.Group[0] } | Sort-Object Ns, Dueño
$sueltos = $afectados | Where-Object { $_.Tipo -notin "Deployment", "StatefulSet" }

function Restart-Unidad($u) {
    oc rollout restart "$($u.Tipo.ToLower())/$($u.Dueño)" -n $u.Ns | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "No pude reiniciar $($u.Tipo)/$($u.Dueño) en $($u.Ns)." }
}
function Wait-Unidad($u) {
    oc rollout status "$($u.Tipo.ToLower())/$($u.Dueño)" -n $u.Ns --timeout="$($EsperaSeg)s" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "$($u.Tipo)/$($u.Dueño) en $($u.Ns) no quedó listo en $EsperaSeg s." }
    Write-Host "  listo: $($u.Ns)/$($u.Dueño)" -ForegroundColor Green
}

Write-Host "`n1) Bases de datos (una a una; cada una sin servicio unos segundos):"
foreach ($u in ($unidades | Where-Object BD)) { Restart-Unidad $u; Wait-Unidad $u }

Write-Host "2) Servicios (rollout: sin corte si tienen 2 réplicas):"
$resto = $unidades | Where-Object { -not $_.BD }
foreach ($u in $resto) { Restart-Unidad $u }
foreach ($u in $resto) { Wait-Unidad $u }

if ($sueltos) {
    Write-Host "`nNo recreados (sin Deployment/StatefulSet, p. ej. Jobs): revisar a mano:" -ForegroundColor Yellow
    $sueltos | ForEach-Object { "  {0}/{1} ({2})" -f $_.Ns, $_.Pod, $_.Tipo }
}
Write-Host "`nMesh reenganchado. Comprobar con la consola de operación (batería salud) o:" -ForegroundColor Green
Write-Host "  oc logs -n ztunnel -l app=ztunnel --since=5m | Select-String 'os error 111'"

# =====================================================================
#  Turno 02 · Pide a Kubernetes que DESALOJE (evict) los pods de un servicio
# =====================================================================
# Un desalojo es una interrupción VOLUNTARIA: lo que hace "oc adm drain" al
# vaciar un nodo para actualizarlo. A diferencia de "oc delete pod", el
# desalojo pregunta antes al PodDisruptionBudget: si quitar ese pod deja al
# servicio por debajo de su mínimo, la API responde 429 y el pod se queda.
# (En CRC no se puede hacer drain: hay un solo nodo. Esto es su equivalente.)
#
# Uso:  C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno02-desalojar.ps1 cuentas
param(
    [Parameter(Mandatory)][string]$Servicio,
    [string]$Proyecto = "nubebank-dev"
)
$pods = oc get pods -n $Proyecto -l "app.kubernetes.io/name=$Servicio" -o jsonpath='{.items[*].metadata.name}'
foreach ($p in ($pods -split ' ' | Where-Object { $_ })) {
    $cuerpo = Join-Path $env:TEMP "desalojo.json"
    [IO.File]::WriteAllText($cuerpo, (@{
        apiVersion = "policy/v1"; kind = "Eviction"
        metadata   = @{ name = $p; namespace = $Proyecto }
    } | ConvertTo-Json))
    Write-Host "$(Get-Date -Format HH:mm:ss)  desalojar $p -> " -NoNewline
    $r = oc create --raw "/api/v1/namespaces/$Proyecto/pods/$p/eviction" -f $cuerpo 2>&1
    if ($LASTEXITCODE -eq 0) { Write-Host "aceptado" -ForegroundColor Green }
    else { Write-Host "RECHAZADO: $r" -ForegroundColor Yellow }
}

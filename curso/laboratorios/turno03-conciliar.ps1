# Turno 03 · Conciliación: ¿cuadra el saldo guardado de cada cuenta con su libro de movimientos?
# Solo LEE la base de Cuentas (SELECT). Funciona en Windows PowerShell 5.1 y en PowerShell 7.
#
#   C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-conciliar.ps1
#   C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-conciliar.ps1 -Cuenta NB1169936082
param(
  [string]$Cuenta,
  [string]$Proyecto = "nubebank-dev"
)
$ErrorActionPreference = "Stop"

# Saldo según el libro = suma de depósitos - suma de retiros.
$libro = "sum(CASE m.tipo WHEN 'DEPOSITO' THEN m.monto ELSE -m.monto END)"

if (-not $Cuenta) {
  Write-Host "Cuentas cuyo saldo guardado NO coincide con su libro de movimientos:" -ForegroundColor Cyan
  $sql = "SELECT c.numero_cuenta, c.saldo AS saldo_guardado, $libro AS saldo_segun_libro, " +
         "count(m.*) AS movimientos FROM cuentas c JOIN movimientos m ON m.cuenta_id = c.id " +
         "GROUP BY c.id HAVING c.saldo <> $libro ORDER BY 1"
} else {
  if ($Cuenta -notmatch '^NB[0-9]+$') { throw "Número de cuenta no válido: $Cuenta" }
  Write-Host "Libro de movimientos de $Cuenta (en orden):" -ForegroundColor Cyan
  $sql = "SELECT m.id, m.tipo, m.monto, m.saldo_resultante, m.descripcion, " +
         "to_char(m.fecha, 'YYYY-MM-DD HH24:MI:SS.MS') AS fecha FROM movimientos m " +
         "JOIN cuentas c ON c.id = m.cuenta_id WHERE c.numero_cuenta = '$Cuenta' ORDER BY m.id"
}

oc exec -n $Proyecto postgresql-cuentas-0 -c postgresql -- psql -d cuentas -c $sql

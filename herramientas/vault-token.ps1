# =====================================================================
#  Token de administración de Vault (operador) para una sesión de trabajo
# =====================================================================
# El token RAÍZ está revocado: el trabajo diario se hace como "operador"
# (política nubebank-operador: gestiona secretos, políticas de lectura y
# roles de Kubernetes; NO puede ampliarse permisos ni desactivar la auditoría).
# El token dura 1 h (máx. 4 h) y queda en la auditoría como "userpass-operador".
#
# La contraseña está FUERA del repositorio:
#   C:\Users\carlos\Claude\Openshift\secretos\vault-operador.json
#
# Uso: el token sale por la salida estándar para encadenarlo por stdin, p. ej.:
#   .\herramientas\vault-token.ps1 | oc exec -i -n nubebank-vault vault-0 -- sh -c 'VAULT_TOKEN=$(tr -d "\r\n"); export VAULT_TOKEN; vault kv list -mount=nubebank dev'
param(
    [string]$Credencial = "$PSScriptRoot\..\..\secretos\vault-operador.json"
)
$ErrorActionPreference = "Stop"
if (-not (Test-Path $Credencial)) { throw "No encuentro la credencial del operador: $Credencial" }
$c = Get-Content $Credencial -Raw | ConvertFrom-Json
# Contraseña por stdin (password=-): no queda en argumentos ni en el historial.
# PowerShell ensucia lo que pasa por la tubería: añade "\r\n", y Windows
# PowerShell 5.1 antepone además un BOM UTF-8 (EF BB BF) aunque se cambie
# $OutputEncoding. Como las contraseñas que genera instalar.sh son solo
# alfanuméricas, tr deja pasar únicamente esos caracteres (igual que en
# vault-abrir.ps1). Sin comillas dobles dentro: 5.1 las destroza.
$token = $c.password | oc exec -i -n nubebank-vault vault-0 -- sh -c "tr -cd A-Za-z0-9 | vault write -field=token auth/userpass/login/$($c.usuario) password=-"
if ($LASTEXITCODE -ne 0 -or -not $token) { throw "Login de $($c.usuario) fallido (¿Vault sellado? -> .\herramientas\vault-abrir.ps1)" }
$token

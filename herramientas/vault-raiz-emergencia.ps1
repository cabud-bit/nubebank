# =====================================================================
#  ROTURA DE CRISTAL: regenerar un token raíz de Vault (solo emergencias)
# =====================================================================
# El token raíz original está REVOCADO. Si hiciera falta (el operador perdió
# su credencial, hay que cambiar algo que solo root puede...), se regenera
# reuniendo el MISMO quórum que para abrir Vault: 3 de las 5 llaves.
# En un banco eso significa reunir a 3 custodios: nadie puede hacerlo solo.
#
# Flujo (OTP): Vault entrega el token CIFRADO con un "one-time password";
# solo quien inició el proceso puede descifrarlo.
#
# Uso:
#   .\herramientas\vault-raiz-emergencia.ps1 -Probar   # genera, verifica y REVOCA (simulacro)
#   .\herramientas\vault-raiz-emergencia.ps1           # devuelve el token raíz por la salida
#                                                      # ¡revocarlo al terminar! (vault token revoke -self)
#
# Requiere DOS cosas (Vault 2.0 ya no permite iniciarlo de forma anónima):
#   1. la cuenta "emergencia" (solo puede iniciar este proceso), y
#   2. 3 de las 5 llaves.
param(
    [switch]$Probar,
    [string]$Llaves = "$PSScriptRoot\..\..\secretos\vault-llaves.json",
    [string]$Cuenta = "$PSScriptRoot\..\..\secretos\vault-emergencia.json"
)
$ErrorActionPreference = "Stop"
$j = Get-Content $Llaves -Raw | ConvertFrom-Json
$c = Get-Content $Cuenta -Raw | ConvertFrom-Json
# Login de la cuenta de emergencia (contraseña por stdin)
$tokEmergencia = $c.password | oc exec -i -n nubebank-vault vault-0 -- sh -c "tr -d '\r\n' | vault write -field=token auth/userpass/login/$($c.usuario) password=-"
if ($LASTEXITCODE -ne 0 -or -not $tokEmergencia) { throw "Login de la cuenta de emergencia fallido" }
# stdin: 1ª línea = token de emergencia; resto = llaves
$entrada = (@($tokEmergencia) + @($j.unseal_keys_b64 | Select-Object -First $j.unseal_threshold) -join "`n") + "`n"
$script = @'
set -eu
read -r T; VAULT_TOKEN=$(printf %s "$T" | tr -d '\r'); export VAULT_TOKEN
vault operator generate-root -cancel >/dev/null 2>&1 || true
INI=$(vault operator generate-root -init -format=json)
NONCE=$(echo "$INI" | sed -n 's/.*"nonce": *"\([^"]*\)".*/\1/p')
OTP=$(echo "$INI"   | sed -n 's/.*"otp": *"\([^"]*\)".*/\1/p')
while read -r LLAVE; do
  LLAVE=$(printf %s "$LLAVE" | tr -d '\r')
  [ -z "$LLAVE" ] && continue
  R=$(printf %s "$LLAVE" | vault write -format=json sys/generate-root/update nonce="$NONCE" key=-)
done
COD=$(echo "$R" | sed -n 's/.*"encoded_token": *"\([^"]*\)".*/\1/p')
[ -n "$COD" ] || { echo "ERROR: no se completó el quórum" >&2; exit 1; }
RAIZ=$(vault operator generate-root -decode="$COD" -otp="$OTP")
if [ "${PROBAR:-}" = "si" ]; then
  export VAULT_TOKEN="$RAIZ"
  vault token lookup -format=json | grep -q '"root"' && echo "  1. Token raíz regenerado con el quórum de llaves: FUNCIONA (políticas: root)"
  vault token revoke -self >/dev/null && echo "  2. Token raíz de prueba REVOCADO"
  if vault token lookup >/dev/null 2>&1; then echo "  3. ERROR: el token sigue vivo" >&2; exit 1; else echo "  3. Comprobado: el token ya no sirve"; fi
else
  printf %s "$RAIZ"
fi
'@ -replace "`r", ""
# (Ojo: en PowerShell $modo y $Probar no pueden llamarse igual: no distingue mayúsculas.)
$modo = if ($Probar) { "si" } else { "no" }
$entrada | oc exec -i -n nubebank-vault vault-0 -- env PROBAR=$modo sh -c $script
if ($LASTEXITCODE -ne 0) { throw "Falló la regeneración del token raíz" }

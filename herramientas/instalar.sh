#!/bin/bash
# =====================================================================
#  Instalador de NubeBank: de un clúster OpenShift vacío al banco completo
# =====================================================================
# Uso (como administrador del clúster, desde tu clon del repositorio):
#   bash herramientas/instalar.sh [opciones] [fases...]
#   bash herramientas/instalar.sh                       # todas las fases, en orden
#   bash herramientas/instalar.sh entorno aplicaciones  # solo esas fases
# Opciones:
#   --perfil alumno|completo   alumno (por defecto en un clúster nuevo): 1 réplica,
#                              para CRC con ~20 GB. Se recuerda en el clúster.
#   --repo <url>               tu repositorio en GitHub (por defecto: git remote origin)
#
# Reglas de diseño (ver REPETIBILIDAD.md):
#   - IDEMPOTENTE: se puede repetir cuantas veces se quiera; lo que ya está, se deja.
#   - Git es igual para todos los clústeres. Lo que cambia de un clúster a otro
#     (dominio, claves, contraseñas) lo DESCUBRE o lo GENERA este script, y nunca
#     se guarda en el repositorio.
#   - Cada fase espera a que lo anterior esté listo antes de seguir.
set -euo pipefail
cd "$(dirname "$0")/.."

log()  { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok()   { printf '   \033[32m✔\033[0m %s\n' "$*"; }
falla(){ printf '   \033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }

# Crea un namespace si no existe (sin tocarlo si ya existe).
asegurar_ns() { oc get ns "$1" >/dev/null 2>&1 || oc create ns "$1" >/dev/null; }

# Valor guardado en el ConfigMap nubebank-entorno (vacío si no existe).
entorno() { oc get cm nubebank-entorno -n nubebank-dev -o jsonpath="{.data.$1}" 2>/dev/null || true; }

# Aplica una PLANTILLA del repo rellenando ${REPO_GIT} y ${COMPONENTES} con los
# valores de ESTE clúster (guardados por la fase "entorno"), más los VAR=valor
# extra que se pasen:  aplicar_plantilla fichero.yaml [VAR=valor ...]
# Si queda algún ${...} sin rellenar, se detiene (no se aplica a medias).
aplicar_plantilla() {
  local f="$1" repo comp args=() kv texto; shift
  repo=$(entorno REPO_GIT); [ -n "$repo" ] || falla "falta la fase entorno"
  case "$(entorno PERFIL)" in alumno) comp='[perfiles/alumno]';; *) comp='[]';; esac
  args=(-e "s#\${REPO_GIT}#$repo#g" -e "s#\${COMPONENTES}#$comp#g")
  for kv in "$@"; do args+=(-e "s#\${${kv%%=*}}#${kv#*=}#g"); done
  texto=$(sed "${args[@]}" "$f")
  ! grep -v '^ *#' <<<"$texto" | grep -q '\${[A-Z_]*}' || falla "$f: plantilla sin rellenar ($(grep -v '^ *#' <<<"$texto" | grep -o '\${[A-Z_]*}' | sort -u | xargs))"
  oc apply -f - >/dev/null <<<"$texto"
  ok "$f"
}

# ---------------------------------------------------------------------
# Fase "entorno": valores propios de ESTE clúster -> ConfigMap nubebank-entorno
# ---------------------------------------------------------------------
# El dominio de las Routes lo decide cada clúster (CRC: apps-crc.testing; en la
# nube, otro). La Route del gateway no fija host: OpenShift la publica en
# api-nubebank-dev.<dominio>. Keycloak (URL pública, redirect URIs del realm) y
# los servicios (emisor de los JWT) leen la URL de este ConfigMap.
# Repositorio Git de ESTE clúster: cada alumno trabaja en su fork. Por defecto,
# el "origin" del clon desde el que se ejecuta; o --repo https://github.com/<dueño>/<repo>.git
repo_git() {
  local u="${REPO:-$(git remote get-url origin 2>/dev/null || true)}"
  [ -n "$u" ] || falla "no sé el repositorio: usa --repo https://github.com/<dueño>/<repo>.git"
  u="${u%.git}"
  case "$u" in git@github.com:*) u="https://github.com/${u#git@github.com:}";; esac
  case "$u" in https://github.com/*/*) ;; *) falla "el repositorio debe estar en GitHub (el disparador de CI usa su API): $u";; esac
  echo "$u.git"
}

fase_entorno() {
  log "Entorno del clúster"
  local dominio url git gh perfil
  # Perfil: el de la opción, o el que ya tenía el clúster, o "alumno" si es nuevo.
  perfil="${PERFIL:-$(entorno PERFIL)}"; perfil="${perfil:-alumno}"
  case "$perfil" in alumno|completo) ;; *) falla "perfil desconocido: $perfil (alumno | completo)";; esac
  dominio=$(oc get ingresses.config cluster -o jsonpath='{.spec.domain}')
  [ -n "$dominio" ] || falla "no pude leer el dominio del clúster (ingresses.config/cluster)"
  url="https://api-nubebank-dev.${dominio}"
  git=$(repo_git); gh=${git#https://github.com/}; gh=${gh%.git}
  asegurar_ns nubebank-dev
  asegurar_ns nubebank-iam
  oc create configmap nubebank-entorno -n nubebank-dev --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=OIDC_ISSUER="$url/auth/realms/nubebank" \
    --from-literal=REPO_GIT="$git" \
    --from-literal=REPO_GITHUB="$gh"     --from-literal=PERFIL="$perfil" | oc apply -f - >/dev/null
  oc create configmap nubebank-entorno -n nubebank-iam --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=KC_HOSTNAME="$url/auth" | oc apply -f - >/dev/null
  ok "dominio $dominio -> $url"
  ok "repositorio $git"
  ok "perfil $perfil"
}

# ---------------------------------------------------------------------
# Fase "aplicaciones": las Applications de Argo CD de NubeBank
# ---------------------------------------------------------------------
fase_aplicaciones() {
  log "Applications de Argo CD"
  aplicar_plantilla plataforma/gitops/aplicaciones.yaml
  aplicar_plantilla plataforma/mesh/10-mesh-app.yaml
}

# ---------------------------------------------------------------------
# Fase "vault": desplegar, inicializar, abrir, configurar y CARGAR secretos
# ---------------------------------------------------------------------
# Las llaves y contraseñas de ESTE clúster se guardan en $SECRETOS (por defecto
# ../secretos, junto al clon: FUERA del repositorio). Nunca se imprimen.
VAULT_NS="${VAULT_NS:-nubebank-vault}"
VAULT_POD="${VAULT_POD:-vault-0}"
SECRETOS="${SECRETOS:-$(cd .. && pwd)/secretos}"

# (|| true: con pipefail, "head" cierra la tubería, "tr" recibe SIGPIPE y la
#  tubería "falla"; sin esto set -e cortaría el script en silencio.)
aleatoria() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c "${1:-32}" || true; }

# Ejecuta en el pod de Vault con un token que viaja por stdin (primera línea):
# así no aparece en argumentos ni en la lista de procesos. El resto de stdin
# queda para el comando (contraseñas, JSON...).
vexec() {
  local token="$1"; shift
  { printf '%s\n' "$token"; cat; } | oc exec -i -n "$VAULT_NS" "$VAULT_POD" -- \
    sh -c "read -r VAULT_TOKEN; export VAULT_TOKEN; $*"
}
vault_estado() { oc exec -n "$VAULT_NS" "$VAULT_POD" -- vault status -format=json 2>/dev/null || true; }

# Guarda un JSON de credenciales en $SECRETOS (sin mostrarlo).
guardar_credencial() { # fichero usuario metodo password nota
  umask 077
  printf '{\n  "usuario": "%s",\n  "metodo": "%s",\n  "password": "%s",\n  "nota": "%s"\n}\n' "$2" "$3" "$4" "$5" > "$SECRETOS/$1"
}

vault_abrir() {
  local llaves="$SECRETOS/vault-llaves.json" k
  vault_estado | grep -q '"sealed": false' && { ok "Vault abierto"; return; }
  [ -f "$llaves" ] || falla "Vault está sellado y no encuentro $llaves"
  for k in $(grep -A8 '"unseal_keys_b64"' "$llaves" | grep -oE '"[A-Za-z0-9+/=]{20,}"' | tr -d '"' | head -3); do
    printf '%s' "$k" | oc exec -i -n "$VAULT_NS" "$VAULT_POD" -- sh -c 'vault write -format=json sys/unseal key=-' >/dev/null
  done
  vault_estado | grep -q '"sealed": false' || falla "Vault sigue sellado: revisa $llaves"
  ok "Vault abierto (3 de 5 llaves)"
}

# Token del operador (userpass): la administración diaria, sin token raíz.
token_operador() {
  local f="$SECRETOS/vault-operador.json" pass
  [ -f "$f" ] || falla "no encuentro $f"
  pass=$(sed -n 's/.*"password": *"\([^"]*\)".*/\1/p' "$f")
  printf '%s' "$pass" | oc exec -i -n "$VAULT_NS" "$VAULT_POD" -- \
    sh -c 'vault write -field=token auth/userpass/login/operador password=-'
}

# Crea un secreto en Vault SOLO si no existe (nunca sobrescribe: re-ejecutar el
# instalador no cambia contraseñas que ya usan las aplicaciones).
secreto() { # token ruta json
  if vexec "$1" "vault kv get -mount=nubebank $2 >/dev/null 2>&1" </dev/null 2>/dev/null; then
    ok "secreto $2 (ya existía)"
  else
    printf '%s' "$3" | vexec "$1" "vault kv put -mount=nubebank $2 - >/dev/null"
    ok "secreto $2 (generado)"
  fi
}

cargar_secretos() { # token
  local t="$1" s
  for s in cuentas transferencias auditoria; do
    secreto "$t" "dev/postgresql-$s" "{\"database-user\":\"$s\",\"database-name\":\"$s\",\"database-password\":\"$(aleatoria 32)\"}"
  done
  secreto "$t" dev/mongodb-clientes "{\"username\":\"admin\",\"password\":\"$(aleatoria 28)\"}"
  for s in cuentas transferencias; do
    secreto "$t" "dev/oidc/svc-$s" "{\"client-id\":\"svc-$s\",\"client-secret\":\"$(aleatoria 32)\"}"
  done
  for s in auditoria notificaciones transferencias; do
    secreto "$t" "dev/kafka/$s" "{\"username\":\"$s\",\"password\":\"$(aleatoria 32)\"}"
  done
  secreto "$t" dev/keycloak/admin "{\"username\":\"admin\",\"password\":\"$(aleatoria 20)\"}"
  # Usuarios de prueba del realm: el alumno necesita sus contraseñas para entrar
  # al banco -> además de Vault, quedan en $SECRETOS/usuarios-prueba.json.
  if ! vexec "$t" "vault kv get -mount=nubebank dev/keycloak/usuarios-prueba >/dev/null 2>&1" </dev/null 2>/dev/null; then
    local pv pm pe; pv=$(aleatoria 14); pm=$(aleatoria 14); pe=$(aleatoria 14)
    secreto "$t" dev/keycloak/usuarios-prueba "{\"PASS_VALENTINA\":\"$pv\",\"PASS_MATIAS\":\"$pm\",\"PASS_EVA\":\"$pe\"}"
    umask 077
    printf '{\n  "valentina": "%s",\n  "matias": "%s",\n  "eva.ejecutiva": "%s",\n  "nota": "Usuarios de prueba del realm nubebank (ficticios)"\n}\n' "$pv" "$pm" "$pe" > "$SECRETOS/usuarios-prueba.json"
  else
    ok "secreto dev/keycloak/usuarios-prueba (ya existía)"
  fi
}

# Con el token raíz recién creado: configurar, crear operador/emergencia, cargar
# secretos y REVOCAR el raíz. Si se corta a medias, re-ejecutar lo reanuda.
vault_bootstrap() { # raiz
  local raiz="$1" llaves="$SECRETOS/vault-llaves.json" po pe
  vexec "$raiz" "$(sed '/^VAULT_TOKEN=\$(tr/d' plataforma/seguridad/20-vault-configurar.sh)" </dev/null >/dev/null
  ok "configurado (auditoría, KV, roles por proyecto, políticas)"
  po=$(aleatoria 32); pe=$(aleatoria 32)
  printf '%s' "$po" | vexec "$raiz" "vault write auth/userpass/users/operador password=- token_policies=nubebank-operador token_ttl=1h token_max_ttl=4h >/dev/null"
  printf '%s' "$pe" | vexec "$raiz" "vault write auth/userpass/users/emergencia password=- token_policies=nubebank-emergencia token_ttl=15m token_max_ttl=15m >/dev/null"
  guardar_credencial vault-operador.json operador userpass "$po" "Administración diaria de Vault (herramientas/vault-token.ps1)"
  guardar_credencial vault-emergencia.json emergencia userpass "$pe" "SOLO emergencias: + 3 de las 5 llaves (vault-raiz-emergencia.ps1)"
  ok "usuarios operador y emergencia (credenciales en $SECRETOS)"
  cargar_secretos "$raiz"
  # El token raíz no se guarda: se revoca y se marca en el fichero de llaves.
  vexec "$raiz" "vault token revoke -self >/dev/null" </dev/null
  sed -i 's/"root_token": *"[^"]*"/"root_token": "REVOCADO"/' "$llaves"
  ok "token raíz REVOCADO"
}

fase_vault_inicializar() {
  local llaves="$SECRETOS/vault-llaves.json" raiz=""
  mkdir -p "$SECRETOS"; chmod 700 "$SECRETOS" 2>/dev/null || true
  case "$SECRETOS" in "$(pwd)"/*) falla "SECRETOS ($SECRETOS) está DENTRO del repositorio";; esac
  if vault_estado | grep -q '"initialized": false'; then
    log "Vault: primera inicialización"
    # Llaves de OTRO clúster (p. ej. un CRC anterior): se apartan, no se pisan.
    [ -f "$llaves" ] && mv "$llaves" "$llaves.anterior-$(date +%Y%m%d%H%M%S)"
    umask 077
    oc exec -n "$VAULT_NS" "$VAULT_POD" -- vault operator init -format=json > "$llaves"
    ok "inicializado: 5 llaves (umbral 3) en $llaves"
    vault_abrir
    vault_bootstrap "$(sed -n 's/.*"root_token": *"\([^"]*\)".*/\1/p' "$llaves")"
    return
  fi
  log "Vault: ya inicializado"
  vault_abrir
  [ -f "$llaves" ] && raiz=$(sed -n 's/.*"root_token": *"\([^"]*\)".*/\1/p' "$llaves")
  if [ ! -f "$SECRETOS/vault-operador.json" ] && [ -n "$raiz" ] && [ "$raiz" != REVOCADO ]; then
    log "Vault: instalación interrumpida -> se reanuda con el token raíz"
    vault_bootstrap "$raiz"
    return
  fi
  local t; t=$(token_operador) || falla "login de operador fallido"
  vexec "$t" "$(sed '/^VAULT_TOKEN=\$(tr/d' plataforma/seguridad/20-vault-configurar.sh)" </dev/null >/dev/null
  ok "configuración reaplicada (como operador)"
  cargar_secretos "$t"
  # Si una instalación anterior se cortó entre crear el operador y revocar el
  # raíz, el raíz seguiría vivo en el fichero de llaves: se revoca ahora.
  # (Encontrado al probar una instalación interrumpida, 2026-12-03.)
  if [ -n "$raiz" ] && [ "$raiz" != REVOCADO ]; then
    vexec "$raiz" "vault token revoke -self >/dev/null" </dev/null 2>/dev/null || true
    sed -i 's/"root_token": *"[^"]*"/"root_token": "REVOCADO"/' "$llaves"
    ok "token raíz de una instalación interrumpida: REVOCADO"
  fi
}

# ---------------------------------------------------------------------
# Fase "firmas": solo se ejecutan imágenes firmadas por el Chains de ESTE clúster
# ---------------------------------------------------------------------
# Chains (generateSigningSecret) crea su par de claves en signing-secrets al
# arrancar. La pública ya viene en base64 en el Secret: es justo lo que pide
# keyData de la ClusterImagePolicy.
fase_firmas() {
  log "Política de imágenes firmadas"
  local pub="" i
  for i in $(seq 60); do
    pub=$(oc get secret signing-secrets -n openshift-pipelines -o jsonpath='{.data.cosign\.pub}' 2>/dev/null || true)
    [ -n "$pub" ] && break; sleep 5
  done
  [ -n "$pub" ] || falla "Chains no ha generado openshift-pipelines/signing-secrets (¿fase cluster hecha?)"
  aplicar_plantilla plataforma/seguridad/40-politica-imagenes-firmadas.yaml "CLAVE_FIRMA_B64=$pub"
}

FASES_TODAS=(entorno aplicaciones firmas)

main() {
  oc whoami >/dev/null 2>&1 || falla "no hay sesión de oc (KUBECONFIG / oc login)"
  oc auth can-i '*' '*' --all-namespaces >/dev/null 2>&1 || falla "hace falta un usuario administrador del clúster"
  local fases=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --perfil) PERFIL="${2:?falta el perfil}"; shift 2;;
      --repo)   REPO="${2:?falta la url}"; shift 2;;
      -h|--help) sed -n '2,20p' "$0"; exit 0;;
      -*) falla "opción desconocida: $1";;
      *) fases+=("$1"); shift;;
    esac
  done
  [ ${#fases[@]} -gt 0 ] || fases=("${FASES_TODAS[@]}")
  for f in "${fases[@]}"; do
    declare -F "fase_$f" >/dev/null || falla "fase desconocida: $f (hay: ${FASES_TODAS[*]})"
    "fase_$f"
  done
  log "Listo"
}
main "$@"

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
#   --sin kasten,cumplimiento,monitoreo
#                              piezas opcionales que NO se instalan ("-": ninguna
#                              omitida, el defecto). Se recuerda en el clúster.
#   --admin-argo <usuario>     usuario de la consola que administra Argo CD
#                              (por defecto kubeadmin, el de CRC)
#   --ollama <url>             Ollama del asistente (por defecto http://host.crc.testing:11434)
#   --modelo <nombre>          modelo de Ollama (por defecto qwen3.5). Ambos se recuerdan.
#
# En CRC (portátil de 32 GB), antes de "crc start":
#   crc config set memory 20480; crc config set cpus 8; crc config set disk-size 100
#   crc config set enable-cluster-monitoring true     # salvo --sin monitoreo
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

# Piezas opcionales (--sin kasten,cumplimiento,monitoreo). Se recuerdan en el
# clúster (SIN en nubebank-entorno) como el perfil.
pieza() { case ",$(entorno SIN)," in *",$1,"*) return 1;; *) return 0;; esac; }

# Repite un comando hasta que funcione (o se acabe el tiempo).
#   esperar "descripción" segundos comando...
esperar() {
  local que="$1" max="$2" t=0; shift 2
  until "$@" >/dev/null 2>&1; do
    t=$((t + 5)); [ "$t" -le "$max" ] || falla "tiempo agotado esperando: $que"
    sleep 5
  done
  ok "$que"
}

# oc apply con reintentos: si el fichero trae un tipo cuyo CRD aún no existe
# (lo instala un operator que está arrancando), se reintenta hasta 10 min.
aplicar() {
  local f
  for f in "$@"; do esperar "$f" 600 oc apply -f "$f"; done
}

# Espera a que el operator de una Subscription esté instalado (CSV Succeeded).
csv_listo() { # suscripcion namespace
  local csv; csv=$(oc get subscription.operators.coreos.com "$1" -n "$2" -o jsonpath='{.status.installedCSV}' 2>/dev/null)
  [ -n "$csv" ] && [ "$(oc get csv "$csv" -n "$2" -o jsonpath='{.status.phase}' 2>/dev/null)" = Succeeded ]
}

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
  local dominio url git gh perfil sin p ollama modelo
  # Perfil: el de la opción, o el que ya tenía el clúster, o "alumno" si es nuevo.
  perfil="${PERFIL:-$(entorno PERFIL)}"; perfil="${perfil:-alumno}"
  case "$perfil" in alumno|completo) ;; *) falla "perfil desconocido: $perfil (alumno | completo)";; esac
  # Piezas omitidas: las de --sin, o las que ya tenía el clúster ("-" = ninguna).
  sin="${SIN:-$(entorno SIN)}"; sin="${sin:--}"
  # Modelo del asistente (fase 11). En CRC, el Ollama del PC anfitrión se ve
  # desde el clúster como host.crc.testing (sin exponerlo a la red local).
  ollama="${OLLAMA_URL:-$(entorno OLLAMA_URL)}"; ollama="${ollama:-http://host.crc.testing:11434}"
  modelo="${OLLAMA_MODELO:-$(entorno OLLAMA_MODELO)}"; modelo="${modelo:-qwen3.5}"
  for p in ${sin//,/ }; do case "$p" in -|kasten|cumplimiento|monitoreo) ;; *) falla "pieza desconocida en --sin: $p (kasten, cumplimiento, monitoreo)";; esac; done
  dominio=$(oc get ingresses.config cluster -o jsonpath='{.spec.domain}')
  [ -n "$dominio" ] || falla "no pude leer el dominio del clúster (ingresses.config/cluster)"
  url="https://api-nubebank-dev.${dominio}"
  git=$(repo_git); gh=${git#https://github.com/}; gh=${gh%.git}
  asegurar_ns nubebank-dev
  asegurar_ns nubebank-iam
  asegurar_ns nubebank-ci
  oc create configmap nubebank-entorno -n nubebank-dev --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=OIDC_ISSUER="$url/auth/realms/nubebank" \
    --from-literal=REPO_GIT="$git" \
    --from-literal=REPO_GITHUB="$gh"     --from-literal=PERFIL="$perfil"     --from-literal=SIN="$sin"     --from-literal=OLLAMA_URL="$ollama"     --from-literal=OLLAMA_MODELO="$modelo" | oc apply -f - >/dev/null
  # URL_OAUTH: servidor OAuth de OpenShift de ESTE clúster (redirect del
  # cliente "openshift" del realm operaciones).
  oc create configmap nubebank-entorno -n nubebank-iam --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=URL_OAUTH="https://oauth-openshift.${dominio}"     --from-literal=URL_SSO="https://sso.${dominio}" \
    --from-literal=KC_HOSTNAME="$url/auth" | oc apply -f - >/dev/null
  # Consola de operación: prueba el banco por su URL pública y valida los tokens.
  asegurar_ns nubebank-operacion
  oc create configmap nubebank-entorno -n nubebank-operacion --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=OIDC_ISSUER="$url/auth/realms/nubebank" | oc apply -f - >/dev/null
  # El disparador de CI (nubebank-ci) solo necesita saber qué repositorio vigilar.
  oc create configmap nubebank-entorno -n nubebank-ci --dry-run=client -o yaml     --from-literal=REPO_GIT="$git" --from-literal=REPO_GITHUB="$gh" | oc apply -f - >/dev/null
  ok "dominio $dominio -> $url"
  ok "repositorio $git"
  ok "perfil $perfil"
  [ "$sin" = - ] && ok "piezas opcionales: todas" || ok "piezas omitidas: $sin"
  ok "asistente: modelo $modelo en $ollama"
}

# ---------------------------------------------------------------------
# Fase "aplicaciones": las Applications de Argo CD de NubeBank
# ---------------------------------------------------------------------
fase_aplicaciones() {
  log "Applications de Argo CD"
  aplicar_plantilla plataforma/gitops/aplicaciones.yaml
  aplicar_plantilla plataforma/mesh/10-mesh-app.yaml
  aplicar plataforma/seguridad/10-vault-app.yaml
  pieza kasten && aplicar plataforma/backup/10-kasten-app.yaml
  return 0
}

# ---------------------------------------------------------------------
# Fase "vault_inicializar": inicializar, abrir, configurar y CARGAR secretos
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
  # Realm "operaciones" (login de OpenShift). Bajo dev/keycloak/: solo lo lee
  # nubebank-iam (nunca los servicios del banco, que leen dev/oidc/*).
  secreto "$t" dev/keycloak/openshift-cliente "{\"client-secret\":\"$(aleatoria 40)\"}"
  if ! vexec "$t" "vault kv get -mount=nubebank dev/keycloak/operaciones >/dev/null 2>&1" </dev/null 2>/dev/null; then
    local pa; pa="$(aleatoria 20)A1"      # cumple la política: mayúscula, minúscula, dígito, 14+
    secreto "$t" dev/keycloak/operaciones "{\"PASS_ADMIN_PLATAFORMA\":\"$pa\"}"
    umask 077
    printf '{\n  "usuario": "admin.plataforma",\n  "password_inicial": "%s",\n  "nota": "Login de OpenShift (proveedor keycloak). Contraseña TEMPORAL: al primer acceso pide cambiarla y configurar TOTP (MFA)."\n}\n' "$pa" > "$SECRETOS/plataforma-admin.json"
  else
    ok "secreto dev/keycloak/operaciones (ya existía)"
  fi
  # Desarrollador de ejemplo (grupo desarrolladores -> edit en nubebank-dev).
  if ! vexec "$t" "vault kv get -mount=nubebank dev/keycloak/desarrollador >/dev/null 2>&1" </dev/null 2>/dev/null; then
    local pd; pd="$(aleatoria 20)A1"
    secreto "$t" dev/keycloak/desarrollador "{\"PASS_DESARROLLADOR\":\"$pd\"}"
    umask 077
    printf '{\n  "usuario": "dev.lucas",\n  "password_inicial": "%s",\n  "nota": "Login de OpenShift (proveedor keycloak), grupo desarrolladores (edit en nubebank-dev). Contraseña TEMPORAL: al primer acceso pide cambiarla y configurar TOTP (MFA)."\n}\n' "$pd" > "$SECRETOS/desarrollador.json"
  else
    ok "secreto dev/keycloak/desarrollador (ya existía)"
  fi
  # Consola de operación: administrador de la aplicación (realm nubebank, con
  # TOTP) y cliente sintético de las pruebas E2E (lo lee también la consola).
  if ! vexec "$t" "vault kv get -mount=nubebank dev/keycloak/admin-app >/dev/null 2>&1" </dev/null 2>/dev/null; then
    local pp; pp="$(aleatoria 20)A1"
    secreto "$t" dev/keycloak/admin-app "{\"PASS_ADMIN_APP\":\"$pp\"}"
    umask 077
    printf '{\n  "usuario": "admin.app",\n  "password_inicial": "%s",\n  "nota": "Consola de operación (<URL del banco>/operaciones/), realm nubebank, rol admin-app. Contraseña TEMPORAL: al primer acceso pide cambiarla y configurar TOTP (MFA)."\n}\n' "$pp" > "$SECRETOS/admin-app.json"
  else
    ok "secreto dev/keycloak/admin-app (ya existía)"
  fi
  secreto "$t" dev/keycloak/sintetico "{\"PASS_SINTETICO\":\"$(aleatoria 24)\"}"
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
  if [ ! -f "$SECRETOS/vault-operador.json" ] && [ -n "$raiz" ] && [ "${raiz#REVOCADO}" = "$raiz" ]; then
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
  if [ -n "$raiz" ] && [ "${raiz#REVOCADO}" = "$raiz" ]; then
    vexec "$raiz" "vault token revoke -self >/dev/null" </dev/null 2>/dev/null || true
    sed -i 's/"root_token": *"[^"]*"/"root_token": "REVOCADO"/' "$llaves"
    ok "token raíz de una instalación interrumpida: REVOCADO"
  fi
}

# Fase "abrir" (no va en la instalación): lo que hay que hacer tras un reinicio.
#   bash herramientas/instalar.sh abrir
fase_abrir() {
  log "Abrir Vault"; vault_abrir
  log "Service Mesh tras el reinicio"; mesh_reenrolar
}

# Pods del banco FUERA del mesh tras reiniciar el nodo (pasó el 2026-12-04):
# istio-cni arranca antes de que los pods tengan IP ("does not appear to have
# any assigned IPs yet, deferring ipset sync") y no vuelve a enrolarlos. Quedan
# SIN mTLS ni AuthorizationPolicy, y los pods que sí están dentro (nuevos:
# backups, despliegues) no pueden hablar con ellos (HBONE 15008: connection
# refused). Arreglo sin reiniciar las apps: reiniciar el agente istio-cni,
# que al arrancar reconcilia los pods existentes.
MESH_NS="${MESH_NS:-nubebank-dev}"
pods_fuera_del_mesh() {
  local p
  for p in $(oc get pods -n "$MESH_NS" --field-selector=status.phase=Running -o name); do
    # Señal de enrolado: ztunnel escucha el 15008 (hex 3AA0) dentro del pod.
    oc exec -n "$MESH_NS" "${p#pod/}" -- sh -c \
      "grep -qiE ':3AA0 [0-9A-F]+:[0-9A-F]+ 0A ' /proc/net/tcp /proc/net/tcp6 2>/dev/null" </dev/null 2>/dev/null \
      || echo "${p#pod/}"
  done
}
mesh_reenrolar() {
  local fuera
  fuera=$(pods_fuera_del_mesh)
  [ -z "$fuera" ] && { ok "Todos los pods de $MESH_NS dentro del mesh"; return; }
  ok "Fuera del mesh: $(echo "$fuera" | wc -l) pods -> reinicio el agente istio-cni"
  oc delete pod -n istio-cni -l k8s-app=istio-cni-node --wait=true >/dev/null
  oc rollout status ds/istio-cni-node -n istio-cni --timeout=180s >/dev/null
  sleep 20
  fuera=$(pods_fuera_del_mesh)
  [ -z "$fuera" ] || falla "Siguen fuera del mesh: $(echo $fuera)"
  ok "Todos los pods de $MESH_NS dentro del mesh"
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
  # Hasta 2026-12-04 era una sola política (se construía y ejecutaba en nubebank-dev).
  oc delete clusterimagepolicy nubebank-servicios-firmados --ignore-not-found >/dev/null
}

# ---------------------------------------------------------------------
# Fase "operadores": los operators de OperatorHub, esperando a que estén listos
# ---------------------------------------------------------------------
fase_operadores() {
  log "Operators"
  local f
  local ficheros=(plataforma/cicd/00-operators.yaml plataforma/eventos/00-operator.yaml
                  plataforma/mesh/00-operator-service-mesh.yaml plataforma/seguridad/00-operator-external-secrets.yaml)
  pieza cumplimiento && ficheros+=(plataforma/cumplimiento/00-operator-compliance.yaml)
  # Primera pasada: crea las Subscriptions (algún objeto puede fallar porque su
  # CRD aún no existe: ExternalSecretsConfig; la segunda pasada lo completa).
  for f in "${ficheros[@]}"; do oc apply -f "$f" >/dev/null 2>&1 || true; done
  esperar "OpenShift Pipelines"   900 csv_listo openshift-pipelines-operator-rh openshift-operators
  esperar "OpenShift GitOps"      900 csv_listo openshift-gitops-operator openshift-operators
  esperar "Streams for Kafka"     900 csv_listo amq-streams openshift-operators
  esperar "Service Mesh 3"        900 csv_listo servicemeshoperator3 openshift-operators
  esperar "External Secrets"      900 csv_listo openshift-external-secrets-operator external-secrets-operator
  pieza cumplimiento && esperar "Compliance" 900 csv_listo compliance-operator openshift-compliance
  aplicar "${ficheros[@]}"
}

# ---------------------------------------------------------------------
# Fase "cluster": configuración de CLÚSTER (no la gestiona Argo CD)
# ---------------------------------------------------------------------
fase_cluster() {
  log "Configuración del clúster"
  # Red OVN en modo local gateway: obligatorio para el mesh ambient (sondas).
  # Cambiarlo reinicia la red de los nodos (~1 min): solo si hace falta.
  if [ "$(oc get network.operator cluster -o jsonpath='{.spec.defaultNetwork.ovnKubernetesConfig.gatewayConfig.routingViaHost}')" != true ]; then
    oc patch network.operator cluster --type=merge \
      -p '{"spec":{"defaultNetwork":{"ovnKubernetesConfig":{"gatewayConfig":{"routingViaHost":true}}}}}' >/dev/null
    sleep 30
    esperar "red OVN con routingViaHost (reinicio de ovnkube)" 900 \
      oc wait co/network --for=condition=Progressing=False --timeout=10s
  else
    ok "red OVN con routingViaHost (ya estaba)"
  fi
  # Tekton Chains (firma) + sin RBAC automático para la SA "pipeline".
  esperar "TektonConfig" 600 oc get tektonconfig config
  oc patch tektonconfig config --type merge --patch-file plataforma/cicd/30-tekton-chains.yaml >/dev/null
  ok "Tekton Chains y createRbacResource=false"
  # Argo CD: recursos ajustados (cabe en un portátil).
  esperar "instancia de Argo CD" 600 oc get argocd openshift-gitops -n openshift-gitops
  oc patch argocd openshift-gitops -n openshift-gitops --type merge --patch-file plataforma/gitops/10-argocd-recursos.yaml >/dev/null
  ok "Argo CD: requests/limits"
  aplicar plataforma/cicd/05-plugins-consola.yaml
  # Acceso de administrador a Argo CD: AÑADIR al grupo (no reemplazar a quien ya esté).
  oc get group cluster-admins >/dev/null 2>&1 || oc adm groups new cluster-admins >/dev/null
  oc adm groups add-users cluster-admins "${ADMIN_ARGO:-kubeadmin}" >/dev/null
  ok "grupo cluster-admins (Argo CD): ${ADMIN_ARGO:-kubeadmin}"
  if pieza monitoreo; then
    oc get prometheus k8s -n openshift-monitoring >/dev/null 2>&1 || falla \
      "el monitoreo del clúster está apagado. En CRC: crc stop; crc config set enable-cluster-monitoring true; crc start (o --sin monitoreo)"
    local actual
    actual=$(oc get cm cluster-monitoring-config -n openshift-monitoring -o jsonpath='{.data.config\.yaml}' 2>/dev/null || true)
    if [ -z "$actual" ]; then
      aplicar plataforma/observabilidad/00-monitoreo-usuarios.yaml
    elif grep -q 'enableUserWorkload: *true' <<<"$actual"; then
      ok "monitoreo de aplicaciones (ya estaba)"
    else
      falla "cluster-monitoring-config ya tiene otra configuración: añade 'enableUserWorkload: true' a mano (no la piso)"
    fi
    aplicar plataforma/observabilidad/40-dashboard.yaml
  fi
}

# ---------------------------------------------------------------------
# Fase "permisos_argo": lo que Argo CD no puede darse a sí mismo
# ---------------------------------------------------------------------
fase_permisos_argo() {
  log "Permisos de Argo CD"
  aplicar plataforma/mesh/05-permisos-argocd.yaml
  pieza kasten && aplicar plataforma/backup/00-permisos-argocd.yaml
  return 0
}

# ---------------------------------------------------------------------
# Fase "proyecto": namespaces del banco (con cuota) y realm de Keycloak
# ---------------------------------------------------------------------
fase_proyecto() {
  log "Proyectos"
  aplicar plataforma/01-proyecto-dev.yaml
  aplicar plataforma/cicd/01-proyecto-ci.yaml     # donde se construye (separado del banco)
  # iam, eventos y operacion los rellena Argo CD, que necesita la etiqueta managed-by ANTES.
  # (operacion = consola de operación; fuera del mesh a propósito: prueba el banco
  #  desde FUERA, por la Route pública, como un cliente más.)
  local ns
  for ns in nubebank-iam nubebank-eventos nubebank-operacion; do
    asegurar_ns "$ns"
    oc label ns "$ns" banco=nubebank entorno=dev argocd.argoproj.io/managed-by=openshift-gitops --overwrite >/dev/null
    ok "$ns"
  done
  # Keycloak importa los realms al arrancar (solo los que no existen todavía):
  #   nubebank    -> clientes y empleados del banco
  #   operaciones -> personal de plataforma (login de OpenShift, con MFA)
  oc create configmap keycloak-realm -n nubebank-iam --dry-run=client -o yaml \
    --from-file=realm-nubebank.json=plataforma/iam/realm-nubebank.json \
    --from-file=realm-operaciones.json=plataforma/iam/realm-operaciones.json | oc apply -f - >/dev/null
  ok "ConfigMap keycloak-realm"
}

# ---------------------------------------------------------------------
# Fase "vault": desplegar Vault, inicializarlo y conectar los SecretStores
# ---------------------------------------------------------------------
vault_arrancado() { [ "$(oc get pod "$VAULT_POD" -n "$VAULT_NS" -o jsonpath='{.status.containerStatuses[0].started}' 2>/dev/null)" = true ]; }
fase_vault() {
  log "Vault"
  esperar "namespace $VAULT_NS (Application vault)" 600 oc get ns "$VAULT_NS"
  aplicar plataforma/seguridad/15-vault-networkpolicy.yaml
  esperar "pod $VAULT_POD arrancado (sellado hasta inicializarlo)" 900 vault_arrancado
  fase_vault_inicializar
  log "SecretStores (External Secrets -> Vault)"
  aplicar plataforma/seguridad/30-secretstore-nubebank-dev.yaml \
          plataforma/seguridad/31-secretstore-nubebank-iam.yaml \
          plataforma/seguridad/32-secretstore-nubebank-eventos.yaml \
          plataforma/seguridad/33-secretstore-nubebank-operacion.yaml
  # Que los ExternalSecrets lean YA (no al siguiente intervalo de refresco).
  local ns
  for ns in nubebank-dev nubebank-iam nubebank-eventos; do
    oc annotate externalsecrets --all -n "$ns" force-sync="$(date +%s)" --overwrite >/dev/null 2>&1 || true
  done
  ok "ExternalSecrets: sincronización forzada"
}

# ---------------------------------------------------------------------
# Fase "admision": quién puede actuar como un servicio del mesh
# ---------------------------------------------------------------------
fase_admision() {
  log "Control de admisión"
  aplicar plataforma/seguridad/50-admision-identidades.yaml
}

# ---------------------------------------------------------------------
# Fase "imagenes": primera construcción de los servicios (y de la consola)
# ---------------------------------------------------------------------
# El disparador de CI solo construye lo que CAMBIA (la primera vez marca la línea
# base y no construye nada). En un clúster nuevo no hay imágenes: se encolan aquí
# (PipelineRunPending) y el disparador las lanza de una en una (cuota).
fase_imagenes() {
  log "Primeras imágenes"
  esperar "Pipeline nubebank-ci (Argo CD)" 900 oc get pipeline nubebank-ci -n nubebank-ci
  local s repo; repo=$(entorno REPO_GIT)
  local dst
  for s in clientes cuentas transferencias auditoria notificaciones asistente consola; do
    dst=nubebank-dev; [ "$s" != consola ] || dst=nubebank-operacion
    if oc get istag "$s:latest" -n "$dst" >/dev/null 2>&1; then
      ok "$s (imagen ya construida)"; continue
    fi
    if oc get pipelinerun -n nubebank-ci -l "nubebank.io/servicio=$s" \
         -o custom-columns=FIN:.status.completionTime --no-headers 2>/dev/null | grep -q '<none>'; then
      ok "$s (ya en cola)"; continue
    fi
    oc create -f - >/dev/null <<PR
apiVersion: tekton.dev/v1
kind: PipelineRun
metadata:
  generateName: ci-$s-
  namespace: nubebank-ci
  labels: { nubebank.io/servicio: $s, nubebank.io/origen: instalador }
spec:
  status: PipelineRunPending
  pipelineRef: { name: nubebank-ci }
  taskRunTemplate: { serviceAccountName: ci-nubebank }
  params:
    - { name: servicio, value: $s }
    - { name: revision, value: main }
    - { name: repositorio, value: "$repo" }
    - { name: destino, value: $dst }
  workspaces:
    - { name: fuente, emptyDir: {} }
PR
    ok "$s (encolada; el disparador la lanza)"
  done
}

# ---------------------------------------------------------------------
# Fase "kasten" (opcional): backup con Kasten K10 a un S3 propio inmutable
# ---------------------------------------------------------------------
s3() { # metodo ruta [cabeceras...] -> código HTTP
  local m="$1" r="$2"; shift 2
  if [ "$m" = HEAD ]; then set -- --head "$@"; else set -- -X "$m" "$@"; fi   # (-X HEAD esperaría un cuerpo)
  curl -s -o /dev/null -w '%{http_code}' --max-time 20 --aws-sigv4 "aws:amz:us-east-1:s3" \
    --user "$S3_AK:$S3_SK" "$@" "http://127.0.0.1:17070$r"
}
fase_kasten() {
  pieza kasten || { log "Kasten: omitido (--sin kasten)"; return 0; }
  log "Kasten: almacén S3"
  asegurar_ns nubebank-almacen
  # Credenciales del almacén: generadas UNA vez por clúster; Kasten usa las mismas.
  if ! oc get secret almacen-s3-credenciales -n nubebank-almacen >/dev/null 2>&1; then
    oc create secret generic almacen-s3-credenciales -n nubebank-almacen \
      --from-literal=access-key="nubebank$(aleatoria 8 | tr 'A-Z' 'a-z')" --from-literal=secret-key="$(aleatoria 40)" >/dev/null
    ok "credenciales S3 (generadas)"
  fi
  S3_AK=$(oc get secret almacen-s3-credenciales -n nubebank-almacen -o jsonpath='{.data.access-key}' | base64 -d)
  S3_SK=$(oc get secret almacen-s3-credenciales -n nubebank-almacen -o jsonpath='{.data.secret-key}' | base64 -d)
  aplicar plataforma/backup/20-almacen-s3.yaml
  esperar "almacén S3 en marcha" 600 oc rollout status deploy/almacen-s3 -n nubebank-almacen --timeout=10s
  # Bucket con Object Lock: solo se puede activar al CREARLO.
  oc port-forward -n nubebank-almacen svc/almacen-s3 17070:7070 >/dev/null 2>&1 &
  local pf=$! codigo
  esperar "túnel al almacén" 60 curl -s -o /dev/null http://127.0.0.1:17070/
  codigo=$(s3 HEAD /nubebank-backups)
  if [ "$codigo" = 200 ]; then
    ok "bucket nubebank-backups (ya existía)"
  else
    codigo=$(s3 PUT /nubebank-backups -H "x-amz-bucket-object-lock-enabled: true")
    [ "$codigo" = 200 ] || { kill "$pf" 2>/dev/null; falla "no pude crear el bucket (HTTP $codigo)"; }
    ok "bucket nubebank-backups con Object Lock (creado)"
  fi
  kill "$pf" 2>/dev/null || true

  log "Kasten: K10 y políticas"
  esperar "namespace kasten-io (Application kasten)" 900 oc get ns kasten-io
  oc create secret generic k10-almacen-s3 -n kasten-io --type=secrets.kanister.io/aws --dry-run=client -o yaml \
    --from-literal=aws_access_key_id="$S3_AK" --from-literal=aws_secret_access_key="$S3_SK" | oc apply -f - >/dev/null
  ok "Secret k10-almacen-s3"
  aplicar plataforma/backup/25-script-bloqueo.yaml plataforma/backup/30-herramientas-postgresql.yaml \
          plataforma/backup/35-herramientas-mongodb.yaml
  local b
  for b in herramientas-backup-postgresql herramientas-backup-mongodb; do
    # Ya construida alguna vez (lastVersion > 0): no se repite.
    if [ "$(oc get bc "$b" -n nubebank-dev -o jsonpath='{.status.lastVersion}' 2>/dev/null || echo 0)" -gt 0 ]; then
      ok "imagen $b (ya está o en construcción)"
    else
      oc start-build "$b" -n nubebank-dev >/dev/null; ok "imagen $b (construcción lanzada)"
    fi
  done
  aplicar plataforma/backup/40-perfil-ubicacion.yaml plataforma/backup/50-blueprint-postgresql.yaml \
          plataforma/backup/55-blueprint-mongodb.yaml plataforma/backup/60-politica-nubebank-dev.yaml
}

# ---------------------------------------------------------------------
# Fase "cumplimiento" (opcional): escaneo PCI-DSS con Compliance Operator
# ---------------------------------------------------------------------
fase_cumplimiento() {
  pieza cumplimiento || { log "Cumplimiento: omitido (--sin cumplimiento)"; return 0; }
  log "Cumplimiento PCI-DSS"
  aplicar plataforma/cumplimiento/10-escaneo-pci-dss.yaml
  # Solo en CRC (o donde exista ese componente).
  if oc get ns hostpath-provisioner >/dev/null 2>&1; then
    aplicar plataforma/cumplimiento/20-networkpolicy-hostpath-provisioner.yaml
  fi
}

# ---------------------------------------------------------------------
# Fase "oauth": login de OpenShift con Keycloak (realm operaciones) + MFA
# ---------------------------------------------------------------------
# Requiere: Vault abierto (secretos dev/keycloak/*) y Keycloak con el realm
# "operaciones" importado. Quita htpasswd: kubeadmin queda como emergencia.
fase_oauth() {
  log "Login de OpenShift con Keycloak"
  local url t d
  # Puerta PROPIA del personal (Routes sso-* de plataforma/iam/keycloak.yaml), no la
  # del banco. Se lee el nombre que asignó el router (subdomain "sso" es una petición).
  esperar "Route sso-operaciones (Argo CD)" 600 sh -c '[ -n "$(oc get route sso-operaciones -n nubebank-iam -o jsonpath="{.status.ingress[0].host}")" ]'
  url="https://$(oc get route sso-operaciones -n nubebank-iam -o jsonpath='{.status.ingress[0].host}')/auth"
  # Sin DNS comodín (CRC en Windows/macOS, y también en Linux si NetworkManager no
  # gestiona el DNS, p. ej. Ubuntu): cada nombre va en el fichero hosts, y CRC solo
  # añade los de Routes con spec.host (esta usa subdomain, por portabilidad).
  local h=${url#https://} rc=0; h=${h%%/*}
  curl -sk -o /dev/null --max-time 10 "https://$h/" 2>/dev/null || rc=$?
  if [ "$rc" -eq 6 ]; then
    # La IP depende de la red de CRC: en Linux (libvirt) la VM tiene IP propia
    # (crc ip, normalmente 192.168.130.11); en Windows/macOS (red de usuario) es
    # 127.0.0.1. Fuera de CRC, la IP del router de ingress del clúster.
    local ip="" hosts=/etc/hosts
    case "$(uname -s)" in
      MINGW*|MSYS*|CYGWIN*) ip=127.0.0.1; hosts='C:\Windows\System32\drivers\etc\hosts';;
      Darwin) ip=127.0.0.1;;
      *) ip=$(crc ip 2>/dev/null || true);;
    esac
    if [ -n "$ip" ]; then
      falla "este equipo no resuelve $h. Añadir '$ip $h' a $hosts (como administrador, FUERA de la sección de CRC) y repetir"
    else
      falla "este equipo no resuelve $h. Añadir '<IP del router de ingress> $h' a $hosts (como administrador) y repetir"
    fi
  fi
  esperar "realm operaciones publicado" 600 curl -sfk "$url/realms/operaciones/.well-known/openid-configuration"
  # Secreto del cliente OIDC: de Vault a openshift-config. (No hay SecretStore en
  # openshift-config: el operador de Vault no puede crear políticas nuevas sin el
  # token raíz. Rotarlo = volver a ejecutar esta fase.)
  t=$(token_operador)
  # Fichero temporal (umask 077) y no /dev/stdin: el oc de Windows no lo admite.
  d=$(umask 077; mktemp -d)
  vexec "$t" "vault kv get -mount=nubebank -field=client-secret dev/keycloak/openshift-cliente" </dev/null > "$d/s"
  [ -s "$d/s" ] || { rm -rf "$d"; falla "no pude leer dev/keycloak/openshift-cliente de Vault"; }
  oc create secret generic keycloak-cliente-openshift -n openshift-config --from-file=clientSecret="$d/s" \
    --dry-run=client -o yaml | oc apply -f - >/dev/null
  rm -f "$d/s"
  ok "Secret keycloak-cliente-openshift (desde Vault)"
  # CA que firma la ruta de Keycloak: la del banco (cert-manager) o, si no existe,
  # la del router por defecto.
  oc get secret nubebank-ca -n cert-manager -o jsonpath='{.data.ca\.crt}' 2>/dev/null | base64 -d > "$d/ca.crt" || true
  [ -s "$d/ca.crt" ] || oc get cm default-ingress-cert -n openshift-config-managed -o jsonpath='{.data.ca-bundle\.crt}' > "$d/ca.crt"
  oc create configmap keycloak-ca -n openshift-config --from-file=ca.crt="$d/ca.crt" --dry-run=client -o yaml | oc apply -f - >/dev/null
  rm -rf "$d"; ok "ConfigMap keycloak-ca"
  aplicar_plantilla plataforma/iam/60-oauth-keycloak.yaml URL_KEYCLOAK="$url"
  # Argo CD: admin también para el grupo corporativo (además de cluster-admins).
  oc patch argocd openshift-gitops -n openshift-gitops --type merge -p \
    '{"spec":{"rbac":{"policy":"g, system:cluster-admins, role:admin\ng, cluster-admins, role:admin\ng, plataforma-admins, role:admin\n"}}}' >/dev/null
  ok "Argo CD: plataforma-admins -> role:admin"
  esperar "servidor OAuth con la configuración nueva" 900 \
    sh -c '[ "$(oc get co authentication -o jsonpath="{.status.conditions[?(@.type==\"Progressing\")].status}")" = False ]'
  ok "Entrar: consola -> botón \"keycloak\" (usuario y contraseña inicial en \$SECRETOS/plataforma-admin.json)"
}

# ---------------------------------------------------------------------
# Fase "auditoria": la auditoría del API server sale del nodo (Loki sobre S3)
# ---------------------------------------------------------------------
# Requiere la fase kasten (almacén S3). Bucket PROPIO (nubebank-auditoria).
# LIMITACIÓN DE LAB: el almacén solo tiene usuario raíz (sin IAM): Loki usa sus
# credenciales. En el S3 del sitio de DR: un usuario por bucket.
fase_auditoria() {
  log "Auditoría: OpenShift Logging + Loki"
  aplicar plataforma/observabilidad/70-logging-auditoria.yaml
  esperar "operator Loki" 900 csv_listo loki-operator openshift-operators-redhat
  esperar "operator Logging" 900 csv_listo cluster-logging openshift-logging
  S3_AK=$(oc get secret almacen-s3-credenciales -n nubebank-almacen -o jsonpath='{.data.access-key}' | base64 -d)
  S3_SK=$(oc get secret almacen-s3-credenciales -n nubebank-almacen -o jsonpath='{.data.secret-key}' | base64 -d)
  [ -n "$S3_AK" ] || falla "no hay almacén S3 (fase kasten)"
  aplicar plataforma/backup/20-almacen-s3.yaml          # incluye la NetworkPolicy loki-auditoria
  oc port-forward -n nubebank-almacen svc/almacen-s3 17070:7070 >/dev/null 2>&1 &
  local pf=$! codigo
  esperar "túnel al almacén" 60 curl -s -o /dev/null http://127.0.0.1:17070/
  if [ "$(s3 HEAD /nubebank-auditoria)" = 200 ]; then
    ok "bucket nubebank-auditoria (ya existía)"
  else
    codigo=$(s3 PUT /nubebank-auditoria)
    [ "$codigo" = 200 ] || { kill "$pf" 2>/dev/null; falla "no pude crear el bucket (HTTP $codigo)"; }
    ok "bucket nubebank-auditoria (creado)"
  fi
  kill "$pf" 2>/dev/null || true
  oc create secret generic loki-s3 -n openshift-logging --dry-run=client -o yaml \
    --from-literal=endpoint=http://almacen-s3.nubebank-almacen.svc:7070 \
    --from-literal=bucketnames=nubebank-auditoria --from-literal=region=us-east-1 \
    --from-literal=access_key_id="$S3_AK" --from-literal=access_key_secret="$S3_SK" \
    --from-literal=forcepathstyle=true | oc apply -f - >/dev/null
  ok "Secret loki-s3"
  aplicar plataforma/observabilidad/71-lokistack-auditoria.yaml
  esperar "LokiStack lista" 1200 sh -c '[ "$(oc get lokistack nubebank-logs -n openshift-logging -o jsonpath="{.status.conditions[?(@.type==\"Ready\")].status}")" = True ]'
  esperar "ClusterLogForwarder listo" 600 sh -c '[ "$(oc get clusterlogforwarder auditoria -n openshift-logging -o jsonpath="{.status.conditions[?(@.type==\"Ready\")].status}")" = True ]'
}

# ---------------------------------------------------------------------
# Fase "rhacs": Red Hat Advanced Cluster Security (Central + SecuredCluster)
# ---------------------------------------------------------------------
# Control PCI acs-sensor-exists. Dimensionado de lab (ver 71-rhacs-central.yaml).
# Contraseña de "admin" de la consola de RHACS: Secret central-htpasswd (stackrox).
fase_rhacs() {
  pieza cumplimiento || { log "RHACS: omitido (--sin cumplimiento)"; return 0; }
  log "RHACS"
  aplicar plataforma/cumplimiento/70-rhacs.yaml
  esperar "operator RHACS" 900 csv_listo rhacs-operator rhacs-operator
  aplicar plataforma/cumplimiento/71-rhacs-central.yaml
  # La primera vez descarga ~2 GB de imagen (el kubelet descarga de una en una).
  esperar "Central desplegado" 2400 oc rollout status deploy/central -n stackrox --timeout=10s
  # El SecuredCluster necesita un "cluster registration secret" (CRS) emitido por
  # Central. Se genera con el roxctl que trae la propia imagen de Central, una vez.
  if ! oc get secret cluster-registration-secret -n stackrox >/dev/null 2>&1 \
     && ! oc get secret sensor-tls -n stackrox >/dev/null 2>&1; then
    local d; d=$(umask 077; mktemp -d)
    oc exec -n stackrox deploy/central -- env \
      ROX_ADMIN_PASSWORD="$(oc get secret central-htpasswd -n stackrox -o jsonpath='{.data.password}' | base64 -d)" \
      roxctl central crs generate nubebank-crc --max-clusters=1 --valid-for=1h -e localhost:8443 --insecure-skip-tls-verify -o - </dev/null > "$d/crs.yaml" \
      || { rm -rf "$d"; falla "no pude generar el CRS de RHACS"; }
    oc apply -n stackrox -f "$d/crs.yaml" >/dev/null; rm -rf "$d"
    ok "Cluster registration secret (emitido por Central)"
  fi
  esperar "Sensor conectado" 900 oc rollout status deploy/sensor -n stackrox --timeout=10s
  esperar "Collector en el nodo" 600 oc rollout status ds/collector -n stackrox --timeout=10s
  ok "Consola: https://$(oc get route central -n stackrox -o jsonpath='{.spec.host}') (usuario admin)"
}

# ---------------------------------------------------------------------
# Fase "consola": consola de operación (/operaciones/)
# ---------------------------------------------------------------------
# 1. Permisos de LECTURA de la consola sobre los proyectos del banco.
# 2. Keycloak (realm nubebank): rol admin-app, usuario admin.app y cliente
#    sintético. En un clúster nuevo ya vienen en el realm importado; en uno que
#    ya existía (Keycloak no reimporta) se crean aquí. Idempotente.
# 3. Datos del cliente sintético: ficha, dos cuentas y fondos iniciales, creados
#    POR LA API como lo haría un ejecutivo (eva.ejecutiva), y su número de
#    cliente en Keycloak. Resultado: ConfigMap consola-sintetico (de ESTE clúster).
fase_consola() {
  log "Consola de operación"
  aplicar plataforma/operacion/10-consola-rbac.yaml
  local url t pa ps pe tok cli cuentas n
  url=$(entorno URL_PUBLICA); [ -n "$url" ] || falla "falta la fase entorno"
  t=$(token_operador)
  pa=$(vexec "$t" "vault kv get -mount=nubebank -field=PASS_ADMIN_APP dev/keycloak/admin-app" </dev/null 2>/dev/null)
  ps=$(vexec "$t" "vault kv get -mount=nubebank -field=PASS_SINTETICO dev/keycloak/sintetico" </dev/null 2>/dev/null)
  pe=$(vexec "$t" "vault kv get -mount=nubebank -field=PASS_EVA dev/keycloak/usuarios-prueba" </dev/null 2>/dev/null)
  [ -n "$pa" ] && [ -n "$ps" ] && [ -n "$pe" ] || falla "faltan secretos en Vault (fase vault)"
  esperar "Keycloak listo" 900 oc rollout status deploy/keycloak -n nubebank-iam --timeout=10s

  # --- 2. Keycloak: rol y usuarios (contraseñas por stdin, no en la línea de oc) ---
  printf '%s\n%s\n' "$pa" "$ps" | oc exec -i -n nubebank-iam deploy/keycloak -- sh -c '
    read -r PA; read -r PS
    K=/opt/keycloak/bin/kcadm.sh; C=/tmp/kcadm-$$.config; trap "rm -f $C" EXIT
    $K config credentials --config $C --server http://localhost:8080/auth --realm master \
      --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null 2>&1 || exit 1
    $K get roles/admin-app --config $C -r nubebank >/dev/null 2>&1 || {
      $K create roles --config $C -r nubebank -s name=admin-app \
        -s "description=Administrador de la aplicación: consola de operación (/operaciones/), monitoreo y pruebas. No ve datos de clientes" && echo "rol admin-app creado"; }
    usuario() { $K get users --config $C -r nubebank -q username=$1 -q exact=true --fields id --format csv --noquotes; }
    # Crea el usuario si falta y, si no tiene contraseña, se la pone (repara intentos a medias).
    asegurar() { # usuario rol contraseña temporal(true|false) atributos-extra...
      local u=$1 rol=$2 pw=$3 temp=$4; shift 4
      U=$(usuario "$u")
      if [ -z "$U" ]; then
        U=$($K create users --config $C -r nubebank -s username="$u" -s enabled=true -s emailVerified=true "$@" -i)
        $K add-roles --config $C -r nubebank --uusername "$u" --rolename "$rol" && echo "usuario $u creado"
      fi
      if ! $K get users/$U/credentials --config $C -r nubebank | grep -q "\"type\" : \"password\""; then
        if [ "$temp" = true ]; then $K set-password --config $C -r nubebank --userid "$U" --new-password "$pw" --temporary
        else $K set-password --config $C -r nubebank --userid "$U" --new-password "$pw"; fi
        echo "contraseña inicial de $u puesta"
      fi
    }
    asegurar admin.app admin-app "$PA" true -s email=admin.app@nubebank.ejemplo.test \
      -s firstName=Administración -s lastName=Aplicación -s "requiredActions=[\"CONFIGURE_TOTP\",\"UPDATE_PASSWORD\"]"
    asegurar sintetico.e2e cliente "$PS" false -s email=sintetico.e2e@nubebank.ejemplo.test -s firstName=Cliente -s lastName=Sintético' \
    || falla "no pude preparar los usuarios en Keycloak"
  ok "Keycloak: rol admin-app, admin.app y sintetico.e2e"

  # --- 3. Datos sintéticos (si ya están, no se toca nada) ---
  if oc get cm consola-sintetico -n nubebank-operacion >/dev/null 2>&1; then
    ok "cliente sintético (ya preparado: ConfigMap consola-sintetico)"; return 0
  fi
  esperar "API del banco respondiendo" 1800 sh -c "[ \"\$(curl -sk -o /dev/null -w '%{http_code}' $url/api/clientes)\" = 401 ]"
  tok=$(curl -sk "$url/auth/realms/nubebank/protocol/openid-connect/token" --data-urlencode grant_type=password \
    --data-urlencode client_id=pruebas-cli --data-urlencode username=eva.ejecutiva --data-urlencode "password=$pe" \
    | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
  [ -n "$tok" ] || falla "no pude obtener el token de eva.ejecutiva"
  local H="Authorization: Bearer $tok" J="Content-Type: application/json"
  # Ficha del cliente (si quedó de un intento anterior, se reutiliza).
  cli=$(curl -sk -H "$H" "$url/api/clientes?q=sintetico.e2e" | grep -o '"numeroCliente":"CLI-[0-9A-F]*"' | head -1 | cut -d'"' -f4 || true)
  if [ -z "$cli" ]; then
    cli=$(curl -sk -H "$H" -H "$J" "$url/api/clientes" -d '{"nombre":"Cliente","apellido":"Sintético (pruebas de la consola)","tipoDocumento":"PASAPORTE","numeroDocumento":"SINTETICO-E2E","email":"sintetico.e2e@nubebank.ejemplo.test"}' \
      | grep -o '"numeroCliente":"CLI-[0-9A-F]*"' | cut -d'"' -f4 || true)
  fi
  [ -n "$cli" ] || falla "no pude crear la ficha del cliente sintético"
  ok "ficha $cli"
  # Dos cuentas (A y B).
  cuentas=$(curl -sk -H "$H" "$url/api/cuentas?clienteId=$cli" | grep -o '"numeroCuenta":"NB[0-9]*"' | cut -d'"' -f4 | sort || true)
  n=$(wc -w <<<"$cuentas")
  while [ "$n" -lt 2 ]; do
    curl -sk -o /dev/null -H "$H" -H "$J" "$url/api/cuentas" -d "{\"clienteId\":\"$cli\",\"tipo\":\"VISTA\",\"moneda\":\"CLP\"}"
    cuentas=$(curl -sk -H "$H" "$url/api/cuentas?clienteId=$cli" | grep -o '"numeroCuenta":"NB[0-9]*"' | cut -d'"' -f4 | sort || true)
    n=$((n + 1))
  done
  set -- $cuentas; [ -n "${1:-}" ] && [ -n "${2:-}" ] || falla "no pude abrir las cuentas sintéticas"
  # Fondos iniciales en A (clave fija: repetir la fase no deposita dos veces).
  curl -sk -o /dev/null -w '' -H "$H" -H "$J" -H "Idempotency-Key: sintetico-fondeo-inicial" \
    "$url/api/cuentas/$1/depositos" -d '{"monto":"100000","descripcion":"Fondos iniciales de la cuenta sintética (pruebas de la consola)"}'
  ok "cuentas $1 (con fondos) y $2"
  # Número de cliente en Keycloak (va en el token: así el cliente ve SUS cuentas).
  oc exec -i -n nubebank-iam deploy/keycloak -- sh -c '
    K=/opt/keycloak/bin/kcadm.sh; C=/tmp/kcadm-$$.config; trap "rm -f $C" EXIT
    $K config credentials --config $C --server http://localhost:8080/auth --realm master \
      --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null 2>&1 || exit 1
    U=$($K get users --config $C -r nubebank -q username=sintetico.e2e -q exact=true --fields id --format csv --noquotes)
    $K update users/$U --config $C -r nubebank -s "attributes.numeroCliente=[\"'"$cli"'\"]"' </dev/null \
    || falla "no pude poner numeroCliente al usuario sintetico.e2e"
  oc create configmap consola-sintetico -n nubebank-operacion --dry-run=client -o yaml \
    --from-literal=SINTETICO_CLIENTE="$cli" --from-literal=SINTETICO_CUENTA_A="$1" --from-literal=SINTETICO_CUENTA_B="$2" \
    | oc apply -f - >/dev/null
  ok "ConfigMap consola-sintetico"
  # La consola lee el ConfigMap al arrancar (borrar el pod, no tocar el Deployment: es de Argo).
  oc delete pod -n nubebank-operacion -l app.kubernetes.io/name=consola --ignore-not-found >/dev/null
  ok "Entrar: $url/operaciones/ (usuario admin.app; contraseña inicial en \$SECRETOS/admin-app.json)"
}

FASES_TODAS=(entorno operadores cluster permisos_argo proyecto aplicaciones vault firmas admision imagenes kasten cumplimiento rhacs oauth auditoria consola)

main() {
  oc whoami >/dev/null 2>&1 || falla "no hay sesión de oc (KUBECONFIG / oc login)"
  oc auth can-i '*' '*' --all-namespaces >/dev/null 2>&1 || falla "hace falta un usuario administrador del clúster"
  local fases=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --perfil) PERFIL="${2:?falta el perfil}"; shift 2;;
      --repo)   REPO="${2:?falta la url}"; shift 2;;
      --sin)    SIN="${2:?falta la lista (kasten,cumplimiento,monitoreo o -)}"; shift 2;;
      --admin-argo) ADMIN_ARGO="${2:?falta el usuario}"; shift 2;;
      --ollama) OLLAMA_URL="${2:?falta la url}"; shift 2;;
      --modelo) OLLAMA_MODELO="${2:?falta el modelo}"; shift 2;;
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

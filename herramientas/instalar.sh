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
# valores de ESTE clúster (guardados por la fase "entorno").
aplicar_plantilla() {
  local repo comp
  repo=$(entorno REPO_GIT); [ -n "$repo" ] || falla "falta la fase entorno"
  case "$(entorno PERFIL)" in alumno) comp='[perfiles/alumno]';; *) comp='[]';; esac
  sed -e "s#\${REPO_GIT}#$repo#g" -e "s#\${COMPONENTES}#$comp#g" "$1" | oc apply -f - >/dev/null
  ok "$1"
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

FASES_TODAS=(entorno aplicaciones)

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

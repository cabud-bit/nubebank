#!/bin/bash
# =====================================================================
#  Instalador de NubeBank: de un clúster OpenShift vacío al banco completo
# =====================================================================
# Uso (como administrador del clúster, desde la raíz del repositorio):
#   bash herramientas/instalar.sh                 # todas las fases, en orden
#   bash herramientas/instalar.sh entorno         # solo una (o varias) fases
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

# ---------------------------------------------------------------------
# Fase "entorno": valores propios de ESTE clúster -> ConfigMap nubebank-entorno
# ---------------------------------------------------------------------
# El dominio de las Routes lo decide cada clúster (CRC: apps-crc.testing; en la
# nube, otro). La Route del gateway no fija host: OpenShift la publica en
# api-nubebank-dev.<dominio>. Keycloak (URL pública, redirect URIs del realm) y
# los servicios (emisor de los JWT) leen la URL de este ConfigMap.
fase_entorno() {
  log "Entorno del clúster"
  local dominio url
  dominio=$(oc get ingresses.config cluster -o jsonpath='{.spec.domain}')
  [ -n "$dominio" ] || falla "no pude leer el dominio del clúster (ingresses.config/cluster)"
  url="https://api-nubebank-dev.${dominio}"
  asegurar_ns nubebank-dev
  asegurar_ns nubebank-iam
  oc create configmap nubebank-entorno -n nubebank-dev --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=OIDC_ISSUER="$url/auth/realms/nubebank" | oc apply -f - >/dev/null
  oc create configmap nubebank-entorno -n nubebank-iam --dry-run=client -o yaml \
    --from-literal=URL_PUBLICA="$url" \
    --from-literal=KC_HOSTNAME="$url/auth" | oc apply -f - >/dev/null
  ok "dominio $dominio -> $url"
}

FASES_TODAS=(entorno)

main() {
  oc whoami >/dev/null 2>&1 || falla "no hay sesión de oc (KUBECONFIG / oc login)"
  oc auth can-i '*' '*' --all-namespaces >/dev/null 2>&1 || falla "hace falta un usuario administrador del clúster"
  local fases=("$@"); [ ${#fases[@]} -gt 0 ] || fases=("${FASES_TODAS[@]}")
  for f in "${fases[@]}"; do
    declare -F "fase_$f" >/dev/null || falla "fase desconocida: $f (hay: ${FASES_TODAS[*]})"
    "fase_$f"
  done
  log "Listo"
}
main "$@"

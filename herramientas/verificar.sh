#!/bin/bash
# =====================================================================
#  Verificación de NubeBank: ¿el banco funciona Y sus defensas aguantan?
# =====================================================================
# Uso (como administrador, tras herramientas/instalar.sh):
#   bash herramientas/verificar.sh
# Termina en verde (salida 0) o en rojo (salida 1). "AVISO" = aún no se puede
# comprobar (p. ej. el primer backup todavía no ha corrido): no cuenta como fallo.
#
# No cambia nada del banco: solo lee, y crea dos pods "intrusos" de usar y tirar
# (se borran al terminar) para probar que el mesh los rechaza.
set -uo pipefail
cd "$(dirname "$0")/.."
N=nubebank-dev
OKS=0; FALLOS=0; AVISOS=0
bien()  { printf '   \033[32m✔\033[0m %s\n' "$*"; OKS=$((OKS + 1)); }
mal()   { printf '   \033[31m✘ %s\033[0m\n' "$*"; FALLOS=$((FALLOS + 1)); }
aviso() { printf '   \033[33m! %s\033[0m\n' "$*"; AVISOS=$((AVISOS + 1)); }
titulo(){ printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
# comprobar "descripción" comando...  -> ✔ si el comando termina bien
comprobar() { local d="$1"; shift; if "$@" >/dev/null 2>&1; then bien "$d"; else mal "$d"; fi; }
entorno() { oc get cm nubebank-entorno -n $N -o jsonpath="{.data.$1}" 2>/dev/null || true; }
pieza() { case ",$(entorno SIN)," in *",$1,"*) return 1;; *) return 0;; esac; }

oc whoami >/dev/null 2>&1 || { echo "no hay sesión de oc"; exit 1; }
URL=$(entorno URL_PUBLICA)
[ -n "$URL" ] || { echo "falta el ConfigMap nubebank-entorno (¿instalar.sh?)"; exit 1; }

# ---------------------------------------------------------------------
titulo "GitOps: todo lo declarado en Git está aplicado"
while read -r app sync salud; do
  [ "$sync $salud" = "Synced Healthy" ] && bien "Application $app" || mal "Application $app: $sync / $salud"
done < <(oc get applications.argoproj.io -n openshift-gitops --no-headers \
           -o custom-columns=A:.metadata.name,S:.status.sync.status,H:.status.health.status)

# ---------------------------------------------------------------------
titulo "Servicios y bases de datos listos"
for ns in $N nubebank-iam nubebank-eventos; do
  while read -r tipo nombre listos deseados; do
    [ "$deseados" = "<none>" ] && deseados=0
    [ "${listos/<none>/0}" = "$deseados" ] && bien "$ns/$nombre ($listos/$deseados)" \
                                           || mal "$ns/$nombre: ${listos/<none>/0} de $deseados listos"
  done < <(oc get deploy,sts -n "$ns" --no-headers \
             -o custom-columns=T:.kind,N:.metadata.name,L:.status.readyReplicas,D:.spec.replicas 2>/dev/null)
done

comprobar "Kafka (nubebank-eventos) Ready" oc wait kafka --all -n nubebank-eventos --for=condition=Ready --timeout=10s

# ---------------------------------------------------------------------
titulo "Secretos: Vault abierto y External Secrets sincronizados"
oc exec -n nubebank-vault vault-0 -- vault status -format=json 2>/dev/null | grep -q '"sealed": false' \
  && bien "Vault abierto" || mal "Vault sellado (bash herramientas/instalar.sh vault)"
for ns in $N nubebank-iam nubebank-eventos; do
  malos=$(oc get externalsecrets -n "$ns" --no-headers \
            -o custom-columns=N:.metadata.name,R:'.status.conditions[?(@.type=="Ready")].status' 2>/dev/null | awk '$2!="True"{print $1}' | xargs)
  [ -z "$malos" ] && bien "ExternalSecrets de $ns" || mal "ExternalSecrets sin sincronizar en $ns: $malos"
done

# ---------------------------------------------------------------------
titulo "Entrada pública (Route -> gateway)"
codigo() { curl -sk -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
c=$(codigo "$URL/gateway/salud");            [ "$c" = 200 ] && bien "GET /gateway/salud -> 200" || mal "GET /gateway/salud -> $c"
c=$(codigo "$URL/api/cuentas");              [ "$c" = 401 ] && bien "GET /api/cuentas sin token -> 401" || mal "GET /api/cuentas sin token -> $c (se esperaba 401)"
c=$(codigo "$URL/auth/realms/nubebank/.well-known/openid-configuration")
[ "$c" = 200 ] && bien "Keycloak: realm nubebank publicado" || mal "Keycloak: realm nubebank -> $c"
emisor=$(curl -sk --max-time 15 "$URL/auth/realms/nubebank/.well-known/openid-configuration" | grep -o '"issuer":"[^"]*"' | cut -d'"' -f4)
[ "$emisor" = "$(entorno OIDC_ISSUER)" ] && bien "emisor de los tokens = OIDC_ISSUER de los servicios" \
                                         || mal "emisor de Keycloak ($emisor) distinto de OIDC_ISSUER ($(entorno OIDC_ISSUER))"
c=$(codigo "$URL/auth/admin/");              [ "$c" = 403 ] || [ "$c" = 404 ] && bien "consola de admin de Keycloak cerrada desde fuera ($c)" || mal "/auth/admin desde fuera -> $c"

# ---------------------------------------------------------------------
titulo "Mesh: mTLS STRICT y autorización por identidad"
comprobar "ztunnel, istiod e istio-cni sanos" oc wait istio/default istiocni/default ztunnel/default --for=condition=Ready --timeout=10s
modo=$(oc get peerauthentication default -n $N -o jsonpath='{.spec.mtls.mode}' 2>/dev/null)
[ "$modo" = STRICT ] && bien "PeerAuthentication STRICT en $N" || mal "PeerAuthentication de $N: '${modo:-no existe}'"
# Dos intrusos con la etiqueta que la NetworkPolicy deja pasar a PostgreSQL:
#   - fuera del mesh (sin mTLS)          -> lo debe cortar STRICT
#   - dentro del mesh con sa/default     -> lo debe cortar la AuthorizationPolicy
IMG=$(oc get sts postgresql-cuentas -n $N -o jsonpath='{.spec.template.spec.containers[0].image}')
#   - CONTROL: dentro del mesh con sa/backup-bd (permitida) -> DEBE conectar; si no,
#     la prueba no demuestra nada (el pod fallaría por cualquier otro motivo).
# Resultado = código de pg_isready: 0 conecta, 2 sin respuesta.
intruso() { # nombre modo-dataplane serviceaccount
  oc delete pod "$1" -n $N --ignore-not-found --wait=true >/dev/null 2>&1
  oc create -f - >/dev/null <<POD
apiVersion: v1
kind: Pod
metadata:
  name: $1
  namespace: $N
  labels: { nubebank.io/rol: backup, nubebank.io/prueba: intruso, istio.io/dataplane-mode: $2 }
spec:
  restartPolicy: Never
  serviceAccountName: $3
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: c
      image: $IMG
      command: ["pg_isready", "-h", "postgresql-cuentas", "-p", "5432", "-t", "8"]
      resources: { requests: { cpu: 10m, memory: 32Mi }, limits: { cpu: 100m, memory: 64Mi } }
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
POD
  local fase="" i
  for i in $(seq 40); do
    fase=$(oc get pod "$1" -n $N -o jsonpath='{.status.phase}' 2>/dev/null)
    case "$fase" in Succeeded|Failed) break;; esac; sleep 3
  done
  oc get pod "$1" -n $N -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode}' 2>/dev/null || echo "?"
}
trap 'oc delete pod -n $N -l nubebank.io/prueba=intruso --ignore-not-found --wait=false >/dev/null 2>&1' EXIT
f=$(intruso intruso-control ambient backup-bd)
[ "$f" = 0 ] && bien "control: sa/backup-bd dentro del mesh -> conecta (la prueba es válida)"              || mal "control: sa/backup-bd no conecta (pg_isready=$f): las dos pruebas siguientes no demostrarían nada"
f=$(intruso intruso-fuera none default)
[ "$f" = 2 ] && bien "intruso FUERA del mesh -> sin respuesta (STRICT)" || mal "intruso fuera del mesh -> pg_isready=$f (se esperaba 2)"
f=$(intruso intruso-dentro ambient default)
[ "$f" = 2 ] && bien "intruso DENTRO del mesh con sa/default -> sin respuesta (AuthorizationPolicy)" || mal "intruso con sa/default -> pg_isready=$f (se esperaba 2)"

# ---------------------------------------------------------------------
titulo "Control de admisión (quién puede actuar como un servicio)"
if out=$(bash herramientas/probar-admision.sh 2>&1); then
  bien "probar-admision.sh: $(grep -c '^ok ' <<<"$out") casos ok"
else
  mal "probar-admision.sh:"; grep '^XX' <<<"$out" | sed 's/^/      /'
fi

# ---------------------------------------------------------------------
titulo "Asistente (IA): no da más de lo que el usuario ya puede ver"
estado_ia=$(curl -sk --max-time 10 "$URL/api/asistente/info" | grep -o '"ollama":"[^"]*"' | cut -d'"' -f4)
if [ "$estado_ia" = disponible ]; then
  bien "Ollama alcanzable desde el clúster ($(entorno OLLAMA_URL), modelo $(entorno OLLAMA_MODELO))"
  if out=$(bash herramientas/probar-asistente.sh 2>&1); then
    bien "probar-asistente.sh: $(grep -c '^ok ' <<<"$out") ataques/controles ok"
  else
    mal "probar-asistente.sh:"; grep '^XX' -A2 <<<"$out" | sed 's/^/      /'
  fi
else
  aviso "asistente sin modelo (ollama: ${estado_ia:-sin respuesta}); ¿Ollama encendido en $(entorno OLLAMA_URL)?"
fi

# ---------------------------------------------------------------------
titulo "Cadena de suministro: solo imágenes firmadas por ESTE clúster"
pub=$(oc get secret signing-secrets -n openshift-pipelines -o jsonpath='{.data.cosign\.pub}' 2>/dev/null)
pol=$(oc get clusterimagepolicy nubebank-servicios-firmados -o jsonpath='{.spec.policy.rootOfTrust.publicKey.keyData}' 2>/dev/null)
[ -n "$pub" ] && [ "$pub" = "$pol" ] && bien "ClusterImagePolicy con la clave pública de Chains de este clúster" \
                                     || mal "ClusterImagePolicy ausente o con otra clave (bash herramientas/instalar.sh firmas)"
for s in clientes cuentas transferencias auditoria notificaciones asistente; do
  img=$(oc get deploy "$s" -n $N -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null)
  case "$img" in *@sha256:*) bien "$s despliega por digest (inmutable)";;
                 *) aviso "$s despliega por etiqueta ($img): ¿aún no ha pasado por CI?";; esac
done

# ---------------------------------------------------------------------
titulo "Observabilidad"
if pieza monitoreo; then
  q=$(oc exec -n openshift-user-workload-monitoring prometheus-user-workload-0 -c prometheus -- \
        curl -s --max-time 10 http://localhost:9090/api/v1/query --data-urlencode "query=up{namespace=\"$N\"}" 2>/dev/null)
  arriba=$(grep -o '"value":\[[^]]*,"1"\]' <<<"$q" | wc -l); total=$(grep -o '"value":\[' <<<"$q" | wc -l)
  [ "$total" -gt 0 ] && [ "$arriba" = "$total" ] && bien "Prometheus: $arriba/$total objetivos con up=1" \
                                              || mal "Prometheus: $arriba/$total objetivos con up=1"
else
  aviso "monitoreo omitido (--sin monitoreo)"
fi

# ---------------------------------------------------------------------
titulo "Backup"
ult=$(oc get cronjob backup-cuentas -n $N -o jsonpath='{.status.lastSuccessfulTime}' 2>/dev/null)
[ -n "$ult" ] && bien "CronJob backup-cuentas: último éxito $ult" || aviso "CronJob backup-cuentas: aún sin ninguna ejecución correcta"
if pieza kasten; then
  comprobar "Kasten: perfil de ubicación S3 válido" \
    sh -c "oc get profiles.config.kio.kasten.io -n kasten-io -o jsonpath='{.items[*].status.validation}' | grep -q Success"
  estado=$(oc get runactions.actions.kio.kasten.io -n kasten-io --sort-by=.metadata.creationTimestamp \
             -o jsonpath='{.items[-1:].status.state}' 2>/dev/null)
  case "$estado" in
    Complete) bien "Kasten: última ejecución de la política Complete";;
    "")       aviso "Kasten: la política aún no se ha ejecutado";;
    *)        mal "Kasten: última ejecución $estado";;
  esac
else
  aviso "Kasten omitido (--sin kasten)"
fi

# ---------------------------------------------------------------------
titulo "Resultado"
printf '   %d bien, %d avisos, %d fallos\n' "$OKS" "$AVISOS" "$FALLOS"
if [ "$FALLOS" -eq 0 ]; then printf '\n\033[1;32m   NubeBank VERIFICADO\033[0m\n'; exit 0
else printf '\n\033[1;31m   NubeBank con %d fallos\033[0m\n' "$FALLOS"; exit 1; fi

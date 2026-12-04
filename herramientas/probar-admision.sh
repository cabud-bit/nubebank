#!/bin/bash
# Matriz de pruebas de plataforma/seguridad/50-admision-identidades.yaml
# Uso (como admin, con KUBECONFIG apuntando al clúster): bash herramientas/probar-admision.sh
# Usa --as (suplantación) y --dry-run=server: no crea nada, salvo el exec final (true).
# "ok" = resultado esperado; "XX" = la política no se comporta como debe.
# El "atacante" es un usuario con rol edit en el proyecto (lo que tendría un
# desarrollador, un alumno, o una SA de CI mal configurada): la política debe
# frenarlo AUNQUE el RBAC le deje. Se le da edit solo durante la prueba.
N=nubebank-dev; SA=system:serviceaccount
# Imagen cualquiera del clúster (con --dry-run no se descarga).
IMG=$(oc get sts postgresql-cuentas -n $N -o jsonpath='{.spec.template.spec.containers[0].image}')
FALLOS=0
PIPE=prueba-admision-editor
oc create rolebinding prueba-admision-editor -n $N --clusterrole=edit --user=$PIPE >/dev/null
trap 'oc delete rolebinding prueba-admision-editor -n $N >/dev/null' EXIT
pod() { # nombre sa campo(serviceAccountName|serviceAccount)
cat <<Y
{"apiVersion":"v1","kind":"Pod","metadata":{"name":"$1","namespace":"$N","labels":{"prueba":"admision"}},
 "spec":{"$3":"$2","automountServiceAccountToken":false,"containers":[{"name":"c","image":"$IMG","command":["sleep","1"]}]}}
Y
}
crear() { pod "$1" "$2" "$3" | oc create --dry-run=server -f - "${@:4}"; }
# (Sin python ni jq: "oc ... --local" transforma el YAML sin tocar el clúster.)
falso() { oc create deployment cuentas-falso -n $N --image="$IMG" --dry-run=client -o yaml |
          oc set serviceaccount --local -f - cuentas -o yaml | oc create --dry-run=server -f - "$@"; }
imagen() { oc get deploy -n $N cuentas -o yaml |
           oc set image --local -f - "*=registry.example/x@sha256:$(printf '0%.0s' $(seq 64))" -o yaml |
           oc replace --dry-run=server -f - "$@"; }
caso() { # esperado descripcion comando...
  esp=$1; desc=$2; shift 2
  out=$("$@" 2>&1); rc=$?
  if echo "$out" | grep -q "NubeBank:"; then v=DENEGADO; elif [ $rc -eq 0 ]; then v=PERMITIDO; else v="ERROR($(echo "$out"|tail -1|cut -c1-80))"; fi
  if [ "$v" = "$esp" ]; then ok="ok "; else ok="XX "; FALLOS=$((FALLOS + 1)); fi
  printf '%s %-62s %s\n' "$ok" "$desc" "$v"
}
echo "--- Flujos legítimos"
caso PERMITIDO "replicaset-controller crea pod sa/cuentas"        crear t1 cuentas serviceAccountName --as=$SA:kube-system:replicaset-controller
caso PERMITIDO "statefulset-controller crea pod sa/postgresql-cuentas" crear t2 postgresql-cuentas serviceAccountName --as=$SA:kube-system:statefulset-controller
caso PERMITIDO "job-controller crea pod sa/backup-bd"             crear t3 backup-bd serviceAccountName --as=$SA:kube-system:job-controller
caso PERMITIDO "Kasten (kanister-svc) crea pod sa/backup-bd"                      crear t4 backup-bd serviceAccountName --as=$SA:kasten-io:kanister-svc
caso PERMITIDO "editor crea pod sa/default"                       crear t5 default serviceAccountName --as=$PIPE
caso PERMITIDO "ci-nubebank anota deploy/cuentas (CI promover)"   oc annotate --dry-run=server -n $N deploy/cuentas prueba=1 --overwrite --as=$SA:nubebank-ci:ci-nubebank
caso PERMITIDO "cronjob-controller crea Job backup-cuentas"        oc create job --dry-run=server -n $N --from=cronjob/backup-cuentas tprueba --as=$SA:kube-system:cronjob-controller
caso PERMITIDO "image-trigger-controller cambia imagen de cuentas" imagen --as=$SA:openshift-infra:image-trigger-controller
caso PERMITIDO "Argo cambia spec de deploy/cuentas"                oc set env --dry-run=server -n $N deploy/cuentas PRUEBA=1 --as=$SA:openshift-gitops:openshift-gitops-argocd-application-controller
caso PERMITIDO "admin crea pod sa/backup-bd (emergencia)"          crear t6 backup-bd serviceAccountName
echo "--- Ataques (usuario con rol edit)"
caso DENEGADO  "editor crea pod sa/backup-bd"                    crear t7 backup-bd serviceAccountName --as=$PIPE
caso DENEGADO  "editor crea pod con campo antiguo serviceAccount" crear t8 cuentas serviceAccount --as=$PIPE
caso DENEGADO  "editor crea Job desde cronjob backup-cuentas"    oc create job --dry-run=server -n $N --from=cronjob/backup-cuentas tprueba2 --as=$PIPE
caso DENEGADO  "editor crea deployment con sa/cuentas"           falso --as=$PIPE
caso DENEGADO  "editor cambia el comando de deploy/cuentas"     oc set env --dry-run=server -n $N deploy/cuentas PRUEBA=1 --as=$PIPE
caso DENEGADO  "editor cambia la SA de deploy/clientes a cuentas" oc set serviceaccount --dry-run=server -n $N deploy/clientes cuentas --as=$PIPE
caso DENEGADO  "editor pide token de sa/cuentas"                 oc create token -n $N cuentas --duration=10m --as=$PIPE
P=$(oc get pod -n $N -l app.kubernetes.io/name=cuentas -o jsonpath='{.items[0].metadata.name}')
caso DENEGADO  "editor hace exec en un pod de cuentas"           oc exec -n $N $P --as=$PIPE -- true
echo "--- $FALLOS fallos"
exit $((FALLOS > 0))

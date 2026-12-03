# Repetibilidad: desplegar NubeBank en muchos clústeres (alumnos, DR)

**Objetivo:** con un clúster OpenShift vacío y un solo comando, obtener NubeBank completo
y **verificado**, igual en cada clúster. Cada pieza nueva del proyecto debe entrar en este
camino (instalación + verificación); nada de "aplicar a mano" que no esté aquí.

Inventario hecho el 2026-12-03. Estado: **pendiente** salvo lo marcado.

## 1. Lo que ya es repetible (Argo CD desde Git)

| Application | Qué despliega |
|---|---|
| `nubebank-servicios` | 5 servicios + BDs, gateway, SAs, NetworkPolicies, mTLS STRICT, AuthorizationPolicy, PDBs, monitoreo, HPA, pipeline CI (SA `ci-nubebank`) |
| `nubebank-plataforma` | Keycloak, Kafka, topics/usuarios, ExternalSecrets de iam/eventos |
| `nubebank-mesh` | plano de control del mesh (istiod, istio-cni, ztunnel) |
| `vault`, `kasten` | charts Helm |

## 2. Pasos a mano pero declarativos → irán a un bootstrap ordenado

Orden actual (cada uno espera al anterior):

1. Operators: `cicd/00` (Pipelines, GitOps), `seguridad/00` (ESO), `eventos/00` (Kafka),
   `mesh/00` (OSSM 3), `cumplimiento/00` (Compliance). Esperar CSV `Succeeded`.
2. Configuración del clúster: `observabilidad/00` (user workload monitoring), parche OVN
   `routingViaHost: true` (mesh), parche `cicd/30-tekton-chains.yaml` (Chains + `createRbacResource: false`),
   `cicd/05` (plugins de consola), `gitops/acceso-argocd.yaml`.
3. Permisos de Argo: `backup/00`, `mesh/05`.
4. Proyecto: `01-proyecto-dev.yaml` (namespace, cuota, etiquetas `banco`, `istio.io/dataplane-mode`).
5. Applications: `gitops/aplicaciones.yaml`, `seguridad/10`, `backup/10`, `mesh/10`.
6. Vault: `seguridad/15`, inicializar + abrir + `20-vault-configurar.sh`, SecretStores `30–32`,
   cargar los valores de los secretos.
7. Políticas de clúster: `seguridad/40` (imágenes firmadas), `seguridad/50` (admisión).
8. Backup: `backup/20–60` (almacén S3, perfil, blueprints, política).
9. Cumplimiento: `cumplimiento/10`, `20` (esta última solo en CRC).

## 3. Lo que NACE en cada clúster → el bootstrap debe generarlo (no puede ir en Git)

| Pieza | Problema hoy | Solución prevista |
|---|---|---|
| **Dominio** (`apps-crc.testing`) | Fijo en `iam/keycloak.yaml` (`KC_HOSTNAME`), `iam/realm-nubebank.json` (redirect URIs), default de `OIDC_ISSUER` en `src/auth.js` (5 servicios) | Leer `ingresses.config/cluster .spec.domain` e inyectarlo como parámetro de las Applications de Argo (Kustomize). El código sin default: falla si falta la variable |
| **Clave de firma de Chains** | `cicd/cosign.pub` es la de ESTE clúster; en otro, la ClusterImagePolicy rechazaría todas las imágenes | El bootstrap lee la pública de `openshift-pipelines/signing-secrets` y genera la ClusterImagePolicy. (Alternativa de curso: una clave común para todos los alumnos) |
| **Vault** | init/unseal manual, llaves fuera del repo | Script que inicializa, guarda las llaves FUERA del repo, abre, configura y carga secretos **generados aleatoriamente** por clúster |
| **Almacén S3 de Kasten** | credenciales creadas a mano | Generadas por el bootstrap (Secret fuera de Git) |
| **Contraseñas** (BDs, Kafka, Keycloak) | cargadas a mano en Vault | Generadas aleatoriamente por el bootstrap: cada alumno tiene las suyas |

## 4. Particular de CRC

- NetworkPolicy de `hostpath-provisioner` (`cumplimiento/20`): solo si existe ese componente.
- Recursos: CRC con 12 CPU; cuota `limits.cpu: 12` en `nubebank-dev`. Con 3 pipelines a la vez no cabe (2026-12-03).
- Suspender el PC deja OpenShift "Unreachable": `herramientas/crc-arrancar.ps1`.

## 5. Verificación automática (lo que hoy hacemos a mano en cada fase)

Un `herramientas/verificar.sh` que termine en verde/rojo:

- [x] Control de admisión: `herramientas/probar-admision.sh` (18 casos)
- [ ] Caminos del grafo de servicios (gateway → servicios → BDs) y entrada por la Route
- [ ] mTLS: STRICT activo; intruso fuera del mesh rechazado
- [ ] AuthorizationPolicy: intruso dentro del mesh con `sa/default` rechazado
- [ ] Prometheus `up=1` en todos los pods (puerto 9464)
- [ ] Imágenes firmadas (`chains.tekton.dev/signed=true`) y política aplicada
- [ ] Backup: Job `backup-cuentas` y RunAction de Kasten completos
- [ ] Argo: todas las Applications `Synced Healthy`

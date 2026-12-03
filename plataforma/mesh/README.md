# Fase 10 (5) — Service Mesh en modo *ambient*

**Objetivo:** que cada servicio tenga una **identidad criptográfica** (no solo una IP) y que
todo el tráfico entre pods viaje **cifrado con mTLS**, sin tocar el código de las apps.

| Ya teníamos | Responde a | Añade el mesh |
|---|---|---|
| NetworkPolicies | ¿qué **IP/pod** puede conectar? (L3/L4) | — |
| JWT de Keycloak | ¿qué **usuario** pide esto? | — |
| **Service Mesh** | ¿qué **servicio** me llama? ¿va cifrado? | Identidad SPIFFE por ServiceAccount + mTLS |

Identidad de cada pod: `spiffe://cluster.local/ns/<namespace>/sa/<serviceaccount>`.
En banca, cifrar también el tráfico **interno** lo pide PCI-DSS 4.0 (req. 4) y el modelo Zero Trust.

## ¿Por qué *ambient* y no sidecars?

| | Sidecar | Ambient |
|---|---|---|
| Proxy | un Envoy dentro de **cada** pod | **ztunnel**: uno por nodo (L4 + mTLS) |
| Capa 7 (rutas, reintentos) | siempre, en cada pod | solo donde se ponga un **waypoint** |
| Enrolar un servicio | reiniciar pods | etiqueta en el namespace, sin reinicio |
| Coste medido en CRC | ~50–100 MB × pod | istiod 112 Mi + ztunnel 3 Mi + CNI 37 Mi |

## Piezas

| Archivo | Qué es | Quién lo aplica |
|---|---|---|
| `00-operator-service-mesh.yaml` | Operator OSSM 3 (canal fijo `stable-3.5`, Istio v1.31.4) | A mano, admin |
| `05-permisos-argocd.yaml` | ClusterRole mínimo para que Argo gestione `istios/istiocnis/ztunnels` (son de ámbito clúster) | A mano, admin |
| `10-mesh-app.yaml` | Application `nubebank-mesh` de Argo CD | A mano |
| `plano-de-control/` | Namespaces + `IstioCNI` (istio-cni) + `Istio` (istiod, istio-system) + `ZTunnel` (ztunnel) | **Argo CD** |

## Requisito de red: OVN-Kubernetes en *local gateway*

Obligatorio en OpenShift para ambient (doc. OSSM 3.x). Sin él, las sondas
del kubelet a los pods enrolados no pasan por la pila de red del nodo, se saltan la
redirección de ambient y **fallan** (reinicios en bucle).

```powershell
oc patch network.operator.openshift.io cluster --type=merge -p '{"spec":{"defaultNetwork":{"ovnKubernetesConfig":{"gatewayConfig":{"routingViaHost":true}}}}}'
```

Efecto observado (2026-12-03): se reinician `ovnkube-node` y `ovnkube-control-plane`, ~1 min
sin red; después el gateway del banco respondió 200 y ningún operator quedó degradado.
Reversible con `false`. Es configuración del clúster: **repetir en cada clúster (sitio DR incluido)**.

## Instalación desde cero (clúster nuevo o sitio DR)

```powershell
oc apply -f plataforma/mesh/00-operator-service-mesh.yaml        # esperar CSV Succeeded
oc patch network.operator.openshift.io cluster --type=merge -p '{"spec":{"defaultNetwork":{"ovnKubernetesConfig":{"gatewayConfig":{"routingViaHost":true}}}}}'
oc apply -f plataforma/mesh/05-permisos-argocd.yaml
oc apply -f plataforma/mesh/10-mesh-app.yaml
oc apply -f plataforma/seguridad/50-admision-identidades.yaml    # control de admisión (ámbito clúster)
bash herramientas/probar-admision.sh                              # 18 "ok" (o todo junto: herramientas/instalar.sh + verificar.sh)
oc get istio,istiocni,ztunnel                                    # los tres Healthy
```

## Enrolar un namespace (`nubebank-dev`, 2026-12-03)

Etiqueta `istio.io/dataplane-mode: ambient` en `plataforma/01-proyecto-dev.yaml`. Los pods
NO se reinician: istio-cni mete la redirección en los pods ya existentes.

### Lo que se rompió (a propósito) y cómo se arregló

| Síntoma | Causa | Arreglo (`plataforma/05-networkpolicies.yaml`) |
|---|---|---|
| Gateway 503; apps sin BD (`Connection terminated due to connection timeout`); ztunnel: *maybe a NetworkPolicy is blocking HBONE port 15008* | Entre pods enrolados el tráfico llega al **15008** (túnel HBONE), no al puerto de la app; el default-deny solo abría 8080/5432/27017 | Añadir 15008 a cada regla **con los mismos orígenes** (el router, fuera del mesh, sigue solo con 8080) |
| Pods `0/1` reiniciándose; `Readiness probe failed ... context deadline exceeded` | istio-cni traduce el origen de las sondas del kubelet a **169.254.7.127**; OVN deja de verlas como "tráfico del nodo" y el default-deny las tira | NP `permitir-sondas-kubelet-mesh`: solo `169.254.7.127/32`, solo puerto 8080 |

Orden correcto en otro clúster: **primero las NetworkPolicies, luego la etiqueta**.

### Prueba de cifrado (tcpdump en el nodo, `oc debug node/crc -n default`)

| | Antes | Después |
|---|---|---|
| Destino | `postgresql-transferencias:5432` | mismo pod, puerto `15008` |
| Contenido | `SELECT e.id, e.transferencia_id ... FROM transferencia_eventos` legible | ilegible (mTLS) |

Mismos pods, mismas consultas del Outbox, cero cambios de código.

### NetworkPolicies del plano de control

El operator crea las suyas (`istiod`, `ztunnel`, `istio-cni`): abren sus puertos a
**cualquier origen**. Probamos a añadir un default-deny más estricto y no serviría: las
NetworkPolicies son **aditivas** (basta con que una permita). Se dejan las del operator
(mantenidas por Red Hat en cada versión; istiod además exige token de SA válido para emitir
certificados). Cumplen la regla de cumplimiento "toda namespace con NetworkPolicy".

## Estado

- [x] Operator, red, plano de control (istiod, istio-cni, ztunnel) `Healthy` — 2026-12-03
- [x] NetworkPolicies: HBONE 15008 + sondas 169.254.7.127
- [x] `nubebank-dev` enrolado; tráfico entre pods cifrado (verificado con tcpdump)
- [x] Identidad propia para todo lo que habla en el mesh (antes `gateway` y las 4 BDs
      compartían `.../sa/default`): SAs `gateway`, `postgresql-*`, `mongodb-clientes`, `backup-bd`
- [x] Backups de Kasten dentro del mesh (ver abajo); backup completo OK por mTLS

## mTLS STRICT (`plataforma/06-mesh-politicas.yaml`, Argo CD)

STRICT = solo se aceptan conexiones mTLS del mesh. Dos clientes legítimos están FUERA del mesh
y tienen excepción **por puerto**, no por pod:

| Cliente | Destino | Por qué en claro |
|---|---|---|
| Router de OpenShift | `gateway:8080` | Entrada desde Internet (el TLS público termina en el router) |
| Prometheus (user workload) | apps `:9464` | Solo métricas |

Para poder hacerlo, **las métricas salieron del 8080 de la API a su propio puerto 9464**
(`src/metricas.js`, servidor http nativo; `/metrics` en el 8080 ahora da 404). Si compartieran
puerto, abrir `/metrics` a Prometheus abriría la API a cualquiera: separar plano de datos y de
gestión. `PeerAuthentication.selector` solo admite `matchLabels`: una política por
`app.kubernetes.io/component` (`api`, `consumidor`). Las BDs no tienen excepción.

### Experimento: intruso con la etiqueta correcta (2026-12-03)

Pod fuera del mesh (`istio.io/dataplane-mode: none`) con la etiqueta `nubebank.io/rol: backup`,
que la NetworkPolicy `permitir-backup-a-postgresql` deja pasar:

| | `pg_isready -h postgresql-cuentas` |
|---|---|
| Antes (PERMISSIVE) | `accepting connections` — la NetworkPolicy solo mira etiquetas |
| Después (STRICT) | `no response`; ztunnel: `explicitly denied by: istio-system/istio_converted_static_strict` |

Tráfico legítimo tras STRICT: router→gateway 200, gateway→cuentas/transferencias y
transferencias→PostgreSQL por mTLS, Prometheus `up=1` en los 9 pods por el 9464, 0 errores.

**Lección (error mío en el primer intento):** el intruso llevaba primero `app.kubernetes.io/name:
gateway` creyendo que, sin puerto llamado `http`, el Service no lo incluiría. **Sí lo incluyó** en
sus endpoints (~1 min, el router podía mandarle peticiones reales). Para experimentos, usar
etiquetas que **ningún Service** seleccione.

## AuthorizationPolicy por identidad (`plataforma/06-mesh-autorizacion.yaml`, Argo CD)

STRICT dice "solo con mTLS"; AuthorizationPolicy dice **quién** (qué ServiceAccount). Mismo
grafo que las NetworkPolicies, pero sobre la identidad firmada por istiod en vez de etiquetas:

| Destino | Permitido (puerto de la app) |
|---|---|
| gateway | cualquiera al 8080 (router, fuera del mesh; la NP lo limita al router) |
| clientes | `gateway`, `cuentas` |
| cuentas | `gateway`, `transferencias` |
| transferencias, auditoria, notificaciones | `gateway` |
| cada BD | su servicio dueño + `backup-bd` |
| todas las apps | cualquiera al 9464 (Prometheus) |
| todo lo demás | `permitir-nada`: denegar por defecto |

- Solo L4 (identidad, namespace, puerto): sin waypoint ztunnel no ve rutas ni métodos, y si la
  política los pide **deniega todo** por seguridad.
- `source.serviceAccounts: ["ns/sa"]` en vez de `principals`: no fija el trust domain (portable a DR).
- **`selector` solo admite `matchLabels`.** Con `matchExpressions` el dry-run avisa *workload
  selector specified without labels* y la política se aplicaría a TODO el namespace. Una por servicio.

### Lo que pasó al aplicarla (2026-12-03)

ztunnel reevalúa también las **conexiones ya abiertas** cuando cambia una política (bueno:
revocar un acceso corta al instante). Con `oc apply`, `permitir-nada` llegó un instante antes que
las ALLOW → se cortaron las conexiones inactivas de los pools de PostgreSQL → **cuentas,
transferencias y auditoria murieron** (`Unhandled 'error' event` en `pg-pool`) y Kubernetes las
reinició. Dos arreglos:

1. **Bug de la app** (lo habría destapado igual un failover de PostgreSQL): faltaba
   `pool.on("error", ...)`. Ahora se registra un aviso y el pool abre otra conexión.
2. **Orden**: `permitir-nada` lleva `argocd.argoproj.io/sync-wave: "1"` → primero las ALLOW.

Verificación (con las imágenes nuevas): se borró 10 s la ALLOW `postgresql-cuentas` → ztunnel cortó 2
conexiones del pool, cuentas registró `conexión inactiva de PostgreSQL perdida`, **0 reinicios**,
`/salud/listo` 200. Argo (selfHeal, app `nubebank-servicios`) recreó la política antes de 10 s.

(Al reconstruir, los 3 pipelines a la vez agotaron la cuota `limits.cpu` 12 de `nubebank-dev`
— base fija 8,5 — y los builds se cancelaron; relanzados en serie, OK. Nada que ver con el mesh.)

### Experimento: intruso DENTRO del mesh

Pod con la etiqueta `nubebank.io/rol: backup` (la NP le deja pasar), enrolado (mTLS válido, STRICT
le deja pasar), contra `postgresql-cuentas`:

| Identidad del intruso | Resultado |
|---|---|
| `sa/default` | `no response`; ztunnel: *allow policies exist, but none allowed* |
| `sa/backup-bd` (la pide en su spec) | `accepting connections` |

**Lección:** una identidad es tan fuerte como el control de **quién puede crear pods con esa SA**.
Cualquiera con `create pods` en `nubebank-dev` (p. ej. la SA `pipeline` de CI) puede usar
cualquier SA del namespace. Aún le faltaría la contraseña de la BD, pero el cierre real es
**control de admisión** (solo los pods de Kasten/CronJob pueden usar `backup-bd`) — pendiente.

## Control de admisión: quién puede ACTUAR como un servicio (`plataforma/seguridad/50-admision-identidades.yaml`)

ValidatingAdmissionPolicy (CEL dentro del API server, sin operators ni webhooks), proyectos con
`banco=nubebank`. Aplicar a mano como admin (ámbito clúster). Cierra los tres caminos para
hacerse pasar por una identidad protegida (las 11 SAs con permisos en las AuthorizationPolicy):

| Camino | Quién puede |
|---|---|
| Crear un pod con esa SA | su controlador (`replicaset-` / `statefulset-controller`; `backup-bd`: `job-controller` o Kasten `kanister-svc`) |
| Crear / cambiar la `spec` de un Deployment, StatefulSet, ReplicaSet, Job, CronJob con esa SA | Argo CD, `deployment-controller` (RS), `cronjob-controller` (Job), `image-trigger-controller` (imagen). CI solo anota: `spec` igual → permitido |
| `exec` / `attach` / `port-forward` (en cualquier pod del banco) | solo administradores (`attach`: también el API server en builds binarios). `port-forward` además se saltaría el mesh |
| Token de esa SA (TokenRequest) | nadie, salvo el controlador de pull secrets de OpenShift |

"Administrador" = quien podría **borrar la política** (`authorizer` pregunta al RBAC): no tiene
sentido bloquear a quien puede quitar el bloqueo. También se mira el campo antiguo
`spec.serviceAccount` (si no, sería una puerta trasera).

**Cómo se desplegó sin romper nada:** primero `validationActions: [Warn, Audit]`, y en el audit
log (`validation.policy.admission.k8s.io/validation_failure`) aparecieron dos cosas que yo no
había previsto:
- `serviceaccount-pull-secrets-controller` pide cada hora tokens de TODAS las SAs (pull secret
  `<sa>-dockercfg-*`). Permitido: el token tiene audiencia `kubernetes.default.svc` e istiod exige
  `istio-ca` → TokenReview `authenticated=false`: no sirve para el mesh.
- Los pods de Kasten los crea `kanister-svc`, no `executor-svc` como supuse.

Matriz de pruebas (`--as` + `--dry-run=server`) en modo Deny, 2026-12-03: **18/18**. 10 flujos
legítimos permitidos, 8 ataques de una SA `pipeline` comprometida denegados (pod con `backup-bd`,
con el campo antiguo, Job desde el CronJob, Deployment clonado, cambiar comando, cambiar SA,
token, exec). Reales: rollout de cuentas, Job de backup, backup de Kasten → OK; intruso → *forbidden*.

**Lo que NO cubre (riesgos residuales):**
- Argo CD y Kasten tienen permisos de clúster → pasan como administradores. Sus namespaces son
  las joyas de la corona.
- ~~`pipeline` tiene el rol `edit`~~ **Resuelto (2026-12-03):** CI usa la SA `ci-nubebank`
  (`plataforma/cicd/10-pipeline.yaml`): solo builds, `oc tag`, rollout/annotate de los 5
  Deployments y push al registry del proyecto (Tekton Chains sube la firma con esa SA: sin él,
  firma fallida → `SignatureValidationFailed`, visto al probar). Sin Secrets, pods ni exec. El
  operator ya no da `edit` a la SA `pipeline` (`createRbacResource: false` en
  `plataforma/cicd/30-tekton-chains.yaml`; retiró él mismo los RoleBindings). Corre con
  `restricted-v2` (antes `pipelines-scc`).
- La matriz `probar-admision.sh` usa como atacante un usuario con rol `edit` temporal: lo que
  tendría un desarrollador o un alumno. La política debe frenarlo aunque el RBAC le deje.

## Kasten y el mesh

Los pods temporales de volcado (`KubeTask`) corren **en `nubebank-dev`**, así que entran al
mesh solos: con STRICT no hace falta excepción. Identidad `backup-bd` (podOverride en los
blueprints). NetworkPolicies `permitir-backup-a-*` abren también 15008.

**Carrera al arrancar (encontrada 2026-12-03):** en OpenShift istio-cni no va en cadena con el
CNI (`ChainedCNIPlugin: false`): enrola los pods nuevos unos ms *después* de arrancar. Los
servicios tardan segundos en abrir su primera conexión y no lo notan; `pg_dump` conecta en
<0,5 s, la conexión nace en claro y ztunnel la corta al capturar el pod
(`server closed the connection unexpectedly`). Arreglo en los 4 scripts (volcar/restaurar):
esperar a ver el puerto 15008 de ztunnel (hex `3AA0`, estado `0A` LISTEN) en `/proc/net/tcp`
del propio pod — sin privilegios; sin mesh continúa a los 15 s.
Cualquier Job/CronJob que conecte nada más arrancar necesita lo mismo (o reintentos).
- [x] Métricas en puerto aparte (9464) + mTLS STRICT en `nubebank-dev` — 2026-12-03
- [x] AuthorizationPolicy por identidad (L4, denegar por defecto) — 2026-12-03
- [x] Control de admisión: quién puede actuar como cada identidad (VAP) — 2026-12-03
- [x] RBAC mínimo para CI: SA `ci-nubebank`; `pipeline` sin permisos — 2026-12-03
- [ ] Waypoint en `cuentas` (L7)
- [ ] Kiali

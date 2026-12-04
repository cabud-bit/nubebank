# NubeBank 🏦 (banco ficticio)

Simulación de un banco con microservicios sobre OpenShift, construida paso a paso
para aprender arquitectura. Todos los datos son inventados.

## Estructura

```
nubebank/
├── plataforma/      # Lo que prepara el "terreno": proyectos, cuotas, permisos, redes
└── servicios/       # Un directorio por microservicio (clientes, cuentas, ...)
```

## Fases

| Fase | Estado | Qué se construye |
|------|--------|------------------|
| 1. Fundamentos   | ✅ | Proyecto `nubebank-dev`, cuotas, servicio **Clientes** |
| 2. Datos         | ✅ | **Cuentas** sobre PostgreSQL |
| 3. Comunicación  | ✅ | **Transferencias** + API Gateway |
| 4. Seguridad     | ✅ | Auth (Keycloak), TLS, RBAC, NetworkPolicies |
| 5. Eventos       | ✅ | Kafka, Notificaciones, Auditoría |
| 6. Operación     | ✅ | Métricas, alertas, autoescalado |
| 7. DevOps        | ✅ | Pipelines y GitOps |
| 8. Resiliencia   | ✅ | Caos controlado, idempotencia |

## Instalación en un clúster nuevo (un comando)

Los "Pasos" de abajo cuentan **cómo** se construyó cada pieza, para aprender. Para tener
el banco completo en un clúster vacío (portátil de alumno, sitio DR...) no hace falta
seguirlos: el instalador hace todo en orden, esperando a cada dependencia, y se puede
repetir sin miedo (idempotente). Detalles: [REPETIBILIDAD.md](REPETIBILIDAD.md).

```powershell
# CRC en un portátil de 32 GB (una vez, antes de crc start):
crc config set memory 20480
crc config set cpus 8
crc config set disk-size 100
crc config set enable-cluster-monitoring true
crc start
```

```powershell
# Desde tu fork del repositorio, como administrador (Git Bash):
bash herramientas/instalar.sh            # perfil "alumno": 1 réplica por servicio
bash herramientas/verificar.sh           # verde = banco funcionando y defensas probadas
```

- Lo que cambia de un clúster a otro (dominio, clave de firma, contraseñas, llaves de
  Vault) lo **descubre o genera** el instalador; nunca va a Git. Llaves y contraseñas
  quedan en `../secretos/` (fuera del repositorio).
- Opciones: `--perfil completo` (réplicas de producción), `--sin kasten,cumplimiento,monitoreo`,
  `--repo <url de tu fork>`. Fases sueltas: `bash herramientas/instalar.sh vault firmas`.

## Paso 1: el proyecto

```powershell
oc apply -f plataforma/01-proyecto-dev.yaml
oc describe quota -n nubebank-dev
```

## Paso 2: servicio Clientes (Node.js + su propio MongoDB)

```powershell
cd servicios/clientes
oc project nubebank-dev
oc create secret generic mongodb-clientes-credenciales --from-literal=username=admin --from-literal=password=<ALEATORIA>
oc apply -f openshift/10-mongodb-clientes.yaml -f openshift/20-build.yaml
oc start-build clientes --from-dir=. --follow      # sin node_modules en la carpeta
oc apply -f openshift/30-clientes.yaml
```

Back-office: `https://clientes-nubebank-dev.apps-crc.testing`

| Método | Ruta | Qué hace |
|--------|------|----------|
| GET    | `/api/clientes?q=&estado=` | Listar / buscar |
| GET    | `/api/clientes/:id` | Por id o por N° cliente (`CLI-XXXXXXXX`) |
| POST   | `/api/clientes` | Alta (201; 409 si documento/email ya existen) |
| PATCH  | `/api/clientes/:id` | Modificar campos |
| DELETE | `/api/clientes/:id` | Baja lógica (estado `INACTIVO`) |
| GET    | `/salud/vivo`, `/salud/listo` | Liveness / readiness |

## Paso 3: servicio Cuentas (Node.js + PostgreSQL en StatefulSet)

```powershell
cd servicios/cuentas
oc create secret generic postgresql-cuentas-credenciales --from-literal=database-user=cuentas --from-literal=database-password=<ALEATORIA> --from-literal=database-name=cuentas
oc apply -f openshift/10-postgresql-cuentas.yaml -f openshift/20-build.yaml
oc start-build cuentas --from-dir=. --follow      # sin node_modules en la carpeta
oc apply -f openshift/30-cuentas.yaml -f openshift/40-backup.yaml
```

Web: `https://cuentas-nubebank-dev.apps-crc.testing`

| Método | Ruta | Qué hace |
|--------|------|----------|
| GET    | `/api/cuentas?clienteId=` | Listar cuentas |
| POST   | `/api/cuentas` | Abrir cuenta `{clienteId, tipo, moneda}` (valida el cliente contra el servicio Clientes) |
| GET    | `/api/cuentas/:numero` | Consultar cuenta |
| GET    | `/api/cuentas/:numero/movimientos` | Cartola |
| POST   | `/api/cuentas/:numero/depositos` | `{monto: "1000"}` + cabecera opcional `Idempotency-Key` |
| POST   | `/api/cuentas/:numero/retiros` | Igual; 422 si el saldo no alcanza |

Backups: CronJob diario `backup-cuentas` (pg_dump, retención 7). Backup manual:
`oc create job backup-manual-1 --from=cronjob/backup-cuentas`.
Simulacro de restauración: ver `openshift/50-simulacro-restauracion.yaml`.

## Paso 4: Transferencias (Saga) + API Gateway

```powershell
cd servicios/transferencias
oc create secret generic postgresql-transferencias-credenciales --from-literal=database-user=transferencias --from-literal=database-password=<ALEATORIA> --from-literal=database-name=transferencias
oc apply -f openshift/10-postgresql-transferencias.yaml -f openshift/20-build.yaml
oc start-build transferencias --from-dir=. --follow
oc apply -f openshift/30-transferencias.yaml -f ../../gateway/openshift/gateway.yaml
```

**Punto de entrada único:** `https://api-nubebank-dev.apps-crc.testing`
(portal "Banca en línea" en `/`, APIs en `/api/clientes`, `/api/cuentas`, `/api/transferencias`).

Estados de una transferencia:

```
PENDIENTE --débito OK--> DEBITADA --crédito OK--> COMPLETADA
    | débito rechazado        | crédito rechazado
    v                         v
RECHAZADA                COMPENSANDO --reverso OK--> REVERSADA
```

| Método | Ruta | Qué hace |
|--------|------|----------|
| POST | `/api/transferencias` | `{cuentaOrigen, cuentaDestino, monto, descripcion}` + `Idempotency-Key`. 201 completada, 202 en proceso, 422 rechazada/reversada |
| GET  | `/api/transferencias?cuenta=` | Últimas transferencias |
| GET  | `/api/transferencias/:id` | Detalle con la historia de cada paso de la saga |
| PATCH | `/api/cuentas/:numero/estado` | `{estado: "BLOQUEADA"\|"ACTIVA"}` |

Caos controlado: `oc set env deploy/transferencias CAOS_PAUSA_MS=8000` pausa la saga entre débito y
crédito (para bloquear la cuenta destino o matar el pod). Volver a la normalidad: `CAOS_PAUSA_MS-`.

## Paso 5: Seguridad (Keycloak, permisos, NetworkPolicies)

Todo entra por **un solo punto**: `https://api-nubebank-dev.apps-crc.testing`

| Ruta | Qué es | Quién |
|------|--------|-------|
| `/` | Portal "Banca en línea" | rol `cliente` (o `ejecutivo`) |
| `/backoffice/clientes/` | Back-office de clientes | rol `ejecutivo` |
| `/backoffice/cuentas/` | Back-office de cuentas | rol `ejecutivo` |
| `/auth/...` | Keycloak (login OIDC) | todos; `/auth/admin` bloqueado |

Usuarios de prueba (contraseñas aleatorias, guardadas solo en el clúster):

```powershell
$s = (oc get secret keycloak-realm-secretos -n nubebank-iam -o json | ConvertFrom-Json).data; foreach ($k in 'PASS_VALENTINA','PASS_MATIAS','PASS_EVA') { "$k = " + [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s.$k)) }
```

`valentina` y `matias` (clientes), `eva.ejecutiva` (ejecutiva).

Consola de administración de Keycloak (solo local):

```powershell
oc port-forward svc/keycloak 8180:8080 -n nubebank-iam    # luego http://localhost:8180/auth/admin
```

Instalación desde cero:

```powershell
oc new-project nubebank-iam
oc create secret generic keycloak-admin -n nubebank-iam --from-literal=username=admin --from-literal=password=<ALEATORIA>
oc create secret generic keycloak-realm-secretos -n nubebank-iam --from-literal=PASS_VALENTINA=<...> --from-literal=PASS_MATIAS=<...> --from-literal=PASS_EVA=<...> --from-literal=SVC_TRANSFERENCIAS_SECRET=<X> --from-literal=SVC_CUENTAS_SECRET=<Y>
oc create secret generic oidc-svc-transferencias -n nubebank-dev --from-literal=client-id=svc-transferencias --from-literal=client-secret=<X>
oc create secret generic oidc-svc-cuentas -n nubebank-dev --from-literal=client-id=svc-cuentas --from-literal=client-secret=<Y>
oc create configmap keycloak-realm -n nubebank-iam --from-file=realm-nubebank.json=plataforma/iam/realm-nubebank.json
oc apply -f plataforma/iam/keycloak.yaml -f plataforma/04-serviceaccounts.yaml -f plataforma/05-networkpolicies.yaml
```

Matriz de permisos:

| Operación | cliente | ejecutivo | servicio |
|-----------|---------|-----------|----------|
| Ver cuentas / movimientos | solo las suyas | todas | todas |
| Depositar / retirar directo | ✘ | ✔ | ✔ |
| Abrir / bloquear cuenta | ✘ | ✔ | ✘ |
| Transferir | solo desde sus cuentas | desde cualquiera | — |
| Clientes: listar / crear / editar | ✘ (solo ve su ficha) | ✔ | consultar uno |


## Paso 6: Eventos (Kafka con Operator, Outbox, Auditoría y Notificaciones)

```
transferencias ──(misma transacción)──► tabla outbox ──► publicador ──► Kafka "transferencias.eventos" (3 particiones)
                                                                           ├──► grupo "auditoria"      ──► PostgreSQL (todo, para siempre)
                                                                           └──► grupo "notificaciones" ──► avisos (simulados)
```

Instalación:

```powershell
oc apply -f plataforma/eventos/00-operator.yaml          # Streams for Apache Kafka (OperatorHub)
oc apply -f plataforma/eventos/10-kafka.yaml             # clúster KRaft de 1 nodo
oc apply -f plataforma/eventos/20-topics-usuarios.yaml   # topic + usuarios SCRAM con ACLs
# Copiar a nubebank-dev la contraseña de cada KafkaUser como Secret kafka-<servicio> (username, password)
cd servicios/auditoria;      oc apply -f openshift/10-postgresql-auditoria.yaml -f openshift/20-build.yaml; oc start-build auditoria --from-dir=. --follow; oc apply -f openshift/30-auditoria.yaml
cd ../notificaciones;        oc apply -f openshift/20-build.yaml; oc start-build notificaciones --from-dir=. --follow; oc apply -f openshift/30-notificaciones.yaml
```

Back-office de auditoría (rol `ejecutivo`): `https://api-nubebank-dev.apps-crc.testing/backoffice/auditoria/`

Puesta en marcha de un grupo de consumidores nuevo que NO debe procesar la historia (ej. notificaciones):

```bash
kafka-consumer-groups.sh --bootstrap-server ... --group notificaciones --topic transferencias.eventos --reset-offsets --to-latest --execute
```


## Paso 7: Operación (métricas, alertas, dashboard, autoescalado)

Requisito en CRC: `crc config set enable-cluster-monitoring true` y reiniciar.

```powershell
oc apply -f plataforma/observabilidad/00-monitoreo-usuarios.yaml   # Prometheus para aplicaciones
oc apply -f plataforma/observabilidad/10-recoleccion.yaml          # ServiceMonitor, PodMonitor, NetworkPolicy
oc apply -f plataforma/observabilidad/20-alertas.yaml              # 7 alertas (PrometheusRule)
oc apply -f plataforma/observabilidad/30-autoescalado.yaml         # HPA clientes, cuentas, transferencias
oc apply -f plataforma/observabilidad/40-dashboard.yaml            # Observe -> Dashboards -> "NubeBank - Operación"
```

Cada servicio expone `GET /metrics` (solo dentro del clúster; el gateway lo bloquea).

| Alerta | Severidad | Qué significa |
|--------|-----------|---------------|
| NubeBankSagasAtascadas | critical | Transferencias detenidas a mitad de camino (dinero en tránsito) |
| NubeBankOutboxSinPublicar | warning | Eventos sin publicar en Kafka hace > 2 min |
| NubeBankServicioCaido | critical | Prometheus no puede leer un pod |
| NubeBankErroresServidor | critical | > 5 % de respuestas 5xx |
| NubeBankLatenciaAlta | warning | p95 > 500 ms durante 10 min |
| NubeBankIntentosAccesoIndebido | warning | > 5 intentos de operar cuentas ajenas en 5 min |
| NubeBankConsumidorAtrasado | warning | Un grupo de Kafka con > 10 eventos sin procesar |

Prueba de carga (sube el límite del gateway SOLO durante la prueba):

```powershell
oc set env deploy/gateway LIMITE_API=5000r/s
node herramientas/carga.js <token> 240 60 /api/transferencias
oc set env deploy/gateway LIMITE_API=10r/s
```


## Paso 8: DevOps (Tekton + Argo CD)

```
git push ──┬──► Argo CD (sondea GitHub cada ~3 min) ──► aplica los YAML, revierte cambios a mano
           └──► CronJob ci-disparador (cada 2 min) ──► PipelineRun por servicio con código cambiado
                    clonar-y-verificar (npm ci, sintaxis, npm audit) ──► construir (S2I, etiqueta <sha>) ──► promover
```

Desde 2026-12-04 el pipeline vive en el proyecto **`nubebank-ci`**: se construye y firma allí, y el
paso *promover* copia imagen + firma a `nubebank-dev`, que solo ejecuta
(ver [plataforma/cicd/FIRMA-DE-IMAGENES.md](plataforma/cicd/FIRMA-DE-IMAGENES.md)).

Instalación (una vez, equipo de plataforma):

```powershell
oc apply -f plataforma/cicd/00-operators.yaml            # OpenShift Pipelines + OpenShift GitOps
oc label namespace nubebank-dev nubebank-iam nubebank-eventos argocd.argoproj.io/managed-by=openshift-gitops
oc apply -f plataforma/01-proyecto-dev.yaml              # cuota/límites: fuera de Argo CD a propósito
oc apply -f plataforma/cicd/01-proyecto-ci.yaml          # proyecto de CI (construir), separado del banco (ejecutar)
oc apply -f plataforma/gitops/aplicaciones.yaml          # desde aquí, Argo CD aplica todo lo demás desde GitHub
```

Desde entonces **los cambios se hacen con commits**, no con `oc apply`:

| Quiero cambiar… | Hago… | Lo aplica… |
|---|---|---|
| Código de un servicio (`servicios/<x>/src`, `public`, `package*.json`) | commit + push | Pipeline (≈ 3 min) |
| Configuración (YAML en `servicios/*/openshift`, `gateway`, `plataforma/...`) | commit + push | Argo CD (≈ 3 min) |
| Algo "a mano" con `oc` | ✘ | Argo CD lo revierte en segundos |

Pipeline a mano: `oc create -f plataforma/cicd/ejecucion-manual.yaml`.
Consola: *Pipelines → PipelineRuns* (proyecto nubebank-ci) y Argo CD desde el menú de aplicaciones (ícono de cuadrícula) → *Cluster Argo CD*.


## Paso 9: Resiliencia y caos (resultados medidos)

Mejoras: `preStop: sleep 5` en todos los Deployments, PodDisruptionBudgets (`plataforma/06-resiliencia.yaml`)
y un reintento seguro (idempotente) de Transferencias hacia Cuentas ante fallos de conexión.

| Experimento (con carga) | Resultado |
|---|---|
| Rolling restart de cuentas + transferencias, ANTES de las mejoras | 10 errores 503 de 127.391 (0,008 %) |
| Rolling restart, DESPUÉS de las mejoras | **0 errores** de 105.347 |
| 8 pods asesinados de golpe en 1 minuto | 26 errores de 124.227 (0,021 %), recuperación automática |
| PostgreSQL de Cuentas muerto de golpe durante 3.825 transferencias | 15 s sin BD; **suma de dinero idéntica**; sagas interrumpidas completadas por el recuperador |
| Keycloak muerto | APIs siguen respondiendo con tokens existentes; login de vuelta en 16 s |
| Kafka caído (fase 5) | Transferencias siguen; eventos esperan en la outbox; 0 perdidos |

### RTO / RPO

| Falla | RTO (tiempo para volver a operar) | RPO (datos perdidos) |
|---|---|---|
| Un pod de aplicación | ≈ 0 (otras réplicas atienden) | 0 |
| PostgreSQL de Cuentas (proceso) | 15 s | 0 (transacciones confirmadas en disco) |
| Keycloak | 16 s solo para logins nuevos | 0 |
| Kafka | ~1 min | 0 (outbox) |
| Corte de luz del clúster completo | ~10 min (3 cortes reales) | 0 |
| **Pérdida del disco de una base de datos** | minutos (restaurar backup) | **hasta 24 h** (backup diario) ⚠️ |

### Camino a producción (lo que este laboratorio simplifica)

- **Un solo nodo** (CRC): todo cae con él. Producción: 3+ nodos en 3 zonas, `topologySpreadConstraints`.
- **RPO de 24 h** en bases de datos: PostgreSQL con Operator (CloudNativePG / Crunchy), réplicas síncronas y
  archivado continuo de WAL (point-in-time recovery) → RPO de segundos.
- **Backups fuera del clúster** (almacenamiento de objetos, otra región) y cifrados.
- **Secretos** en Vault / External Secrets; **mTLS** entre servicios (Service Mesh); **egress** controlado.
- **Segundo sitio** (DR) con réplica de Kafka (MirrorMaker 2) y de las bases de datos.
- Entornos dev → qa → prod con aprobación humana; imágenes firmadas y escaneadas.

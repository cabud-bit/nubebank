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
| 4. Seguridad     | ⏳ | Auth (Keycloak), TLS, RBAC, NetworkPolicies |
| 5. Eventos       | ⏳ | Kafka, Notificaciones, Auditoría |
| 6. Operación     | ⏳ | Métricas, alertas, autoescalado |
| 7. DevOps        | ⏳ | Pipelines y GitOps |
| 8. Resiliencia   | ⏳ | Caos controlado, idempotencia |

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

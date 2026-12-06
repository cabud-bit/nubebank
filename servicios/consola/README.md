# Consola de operación (`/operaciones/`)

Página para el **administrador de la aplicación** (rol `admin-app` del realm `nubebank`).
Responde a una pregunta: *¿le funciona hoy el banco a un cliente?*

| Pestaña | Qué muestra | De dónde lo saca |
|---|---|---|
| **Estado** | Semáforo por pieza (servicios, bases de datos, Keycloak, Kafka, Vault): réplicas, reinicios, req/s, % de 5xx y p95. Argo CD y retraso de Kafka | API de Kubernetes y Prometheus (Thanos) |
| **Alertas** | Las reglas de Prometheus del banco con su estado (firing / pending / inactive) | Thanos, puerto *tenancy-rules* |
| **Pruebas** | 4 baterías sintéticas bajo demanda + historial | La URL pública del banco, como un cliente |
| **Diagnóstico** | Pods, eventos y logs **censurados** de una pieza (y los del contenedor anterior si se reinició) | API de Kubernetes |
| **Rastrear** | El recorrido de una petición por todos los servicios a partir de su `X-Request-Id` | Logs de los pods |

## Baterías de prueba

| Batería | Comprueba | Automática |
|---|---|---|
| `plataforma` | Réplicas listas, reinicios recientes, Argo CD Synced/Healthy, ExternalSecrets, Kafka Ready y lag, objetivos de Prometheus, alertas, backup < 26 h | cada 10 min |
| `salud` | Gateway, OIDC de Keycloak, Kafka en transferencias/auditoría/notificaciones, Ollama, login y lecturas reales (Cuentas+PostgreSQL, Clientes+MongoDB, Transferencias) | cada 5 min |
| `seguridad` | Sin token y token falso → 401; un cliente no lista clientes, no ve cuentas ajenas, no deposita → 403; `/metrics`, `/auth/admin` y el realm del personal bloqueados; HTTP→HTTPS; mTLS STRICT; ningún pod sin NetworkPolicy | cada 15 min |
| `e2e` | Transferencia **real** de $1 entre las dos cuentas del cliente sintético: saga completa, saldos, evento por Kafka hasta Notificaciones y **devolución** (neto 0) | cada 30 min |

Cada paso lleva su `X-Request-Id` (`consola-…`): el enlace **rastrear** muestra su recorrido.
Si una batería automática falla durante 10 min salta **`NubeBankPruebaSinteticaFallando`** (crítica):
aunque todos los pods estén `Running`, el banco no funciona.

## Diseño y seguridad

```
navegador ──JWT admin-app──► gateway ──► consola (nubebank-operacion, fuera del mesh)
                                            │ token de SU ServiceAccount (solo lectura)
                                            ├──► API de Kubernetes
                                            ├──► Thanos (métricas y alertas)
                                            └──► URL pública del banco (pruebas, como un cliente)
```

- **Solo lectura sobre el clúster** ([`plataforma/operacion/10-consola-rbac.yaml`](../../plataforma/operacion/10-consola-rbac.yaml)):
  sin `secrets`, sin `exec`, sin verbos de escritura. Arreglar algo sigue siendo un commit (Argo CD).
- **Proyecto propio** (`nubebank-operacion`): en `nubebank-dev` el grupo `desarrolladores` tiene `edit`
  y podría lanzar un pod con una ServiceAccount no protegida; aquí solo entran los administradores.
- **Cliente sintético** `sintetico.e2e` (rol `cliente`) con dos cuentas propias. Nunca usa datos de
  clientes reales; sus movimientos llevan la descripción *"Prueba sintética"*.
  Su contraseña está en Vault (`dev/keycloak/sintetico`), que el rol `nubebank-operacion` puede leer
  (es la única ruta que puede leer).
- **Logs censurados** antes de salir de la consola (tokens, JWT, contraseñas).
- **Auditoría**: cada prueba, diagnóstico y rastreo queda en el log JSON de la consola con el usuario.
- `admin.app` tiene **TOTP obligatorio** desde el primer acceso, aunque el realm `nubebank` no lo exija
  al resto: es quien más ve.

## Instalación

Lo hace `herramientas/instalar.sh` (fase `consola`, idempotente): RBAC, rol y usuarios en Keycloak,
ficha + 2 cuentas + fondos del cliente sintético (por la API, como `eva.ejecutiva`) y el ConfigMap
`consola-sintetico`. Contraseña inicial de `admin.app`: `$SECRETOS/admin-app.json`.

La imagen la construye el pipeline (`nubebank-ci`) y la promueve firmada a **`nubebank-operacion`**
(parámetro `destino`).

## Pendiente

- **Salida de red**: la consola no tiene NetworkPolicy de salida. El API de Kubernetes y el router están
  en la red del nodo y en OVN no se pueden elegir por selector de forma portable. Siguiente paso:
  `EgressFirewall` / `AdminNetworkPolicy`.
- Historial de pruebas en memoria (1 réplica). Para alta disponibilidad: guardarlo en una BD y elegir líder.

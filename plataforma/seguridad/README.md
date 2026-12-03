# Fase 10 – Zero Trust (1): secretos con Vault + External Secrets

Antes: cada contraseña se creaba a mano con `oc create secret` (pasaba por la
terminal, el historial, el portapapeles) y nadie sabía qué versión había ni quién
la leía. Ahora:

```
Vault (cifrado, versionado, auditado)
   │  ESO lee con identidad de Kubernetes (ServiceAccount lector-vault, solo lectura de dev/*)
   ▼
ExternalSecret (en Git: solo una REFERENCIA)  ──►  Secret de Kubernetes  ──►  pods
```

| Archivo | Qué es | Quién lo aplica |
|---|---|---|
| `00-operator-external-secrets.yaml` | Operator ESO de Red Hat (canal `stable-v1.3`) + `ExternalSecretsConfig` con la salida de red permitida SOLO hacia Vault | A mano, admin |
| `10-vault-app.yaml` | Application de Argo CD: chart Helm de Vault **0.34.1 (Vault 2.0.4, imagen certificada UBI)** | A mano |
| `15-vault-networkpolicy.yaml` | Solo ESO puede hablar con Vault (puerto 8200) | A mano |
| `20-vault-configurar.sh` | Config idempotente: auditoría, KV v2 `nubebank/`, auth Kubernetes, políticas y roles de lectura, usuarios `operador` y `emergencia` | A mano (token del operador por stdin) |
| `30/31/32-secretstore-*.yaml` | ServiceAccount `lector-vault` + `SecretStore` de cada proyecto | A mano |
| `40-politica-imagenes-firmadas.yaml` | `ClusterImagePolicy`: el nodo solo ejecuta imágenes de los 5 servicios firmadas por Tekton Chains (ver `plataforma/cicd/FIRMA-DE-IMAGENES.md`) | A mano |
| `servicios/*/openshift/05-secretos.yaml`, `iam/05`, `eventos/05` | `ExternalSecret` de cada servicio | **Argo CD** (está en Git) |
| `herramientas/crc-arrancar.ps1` | Inicio del día: `crc start` (o stop+start si el clúster quedó colgado tras suspender el PC), espera a la API y a Vault, y abre Vault | Tú, cada mañana |
| `herramientas/vault-abrir.ps1` | Abre Vault tras reiniciar el CRC (3 de 5 llaves) | Lo llama `crc-arrancar.ps1` |
| `herramientas/vault-token.ps1` | Token de **operador** (1 h) para administrar | Tú, cuando administres |
| `herramientas/vault-raiz-emergencia.ps1` | Rotura de cristal: regenera un raíz (cuenta `emergencia` + 3 llaves). `-Probar` = simulacro | Solo en emergencias |

## Credenciales de Vault — FUERA del repositorio (`C:\Users\carlos\Claude\Openshift\secretos\`)

| Archivo | Qué es | En un banco |
|---|---|---|
| `vault-llaves.json` | 5 llaves Shamir (umbral 3). El token raíz que traía está **REVOCADO** | Cada llave la custodia una persona distinta, o *auto-unseal* con HSM/KMS |
| `vault-operador.json` | Usuario `operador`: administración diaria (tokens de 1 h) | Login por OIDC (Keycloak) + MFA, nominal por persona |
| `vault-emergencia.json` | Usuario `emergencia`: SOLO puede iniciar la regeneración del raíz | Sobre cerrado en caja fuerte |

**Nunca a Git.**

## Administración sin token raíz

El token raíz lo puede TODO y no caduca: en un banco se usa una vez (instalación) y se revoca.

| Quién | Puede | No puede |
|---|---|---|
| `operador` (política `nubebank-operador`) | Gestionar secretos `nubebank/*`, las 3 políticas de lectura, roles de Kubernetes, ver auditoría | Editar su política, `default` ni la de emergencia; crear roles que den `root`/`operador`; crear usuarios; **desactivar la auditoría** |
| `emergencia` (política `nubebank-emergencia`) | Iniciar `generate-root` | Nada más. Sin 3 llaves no sirve |

Pruebas hechas (2026-12-02), todas **denegadas** al operador: ampliar su política, crear un rol
de Kubernetes con `root` o con su propia política, desactivar la auditoría, crear otro usuario,
editar `default`.

**Simulacro de rotura de cristal** (`vault-raiz-emergencia.ps1 -Probar`): cuenta de emergencia +
3 llaves → token raíz nuevo con política `root` → revocado al momento → comprobado que ya no sirve.
Solo DESPUÉS de probar la vuelta atrás se revocó el raíz original.

Lecciones:
- **Lista de permitidos, no de prohibidos.** La primera política permitía `sys/policies/acl/*`
  salvo la suya, y dejaba editar `default`, que llevan TODOS los tokens: el operador podía
  darse poder total. Se cambió a enumerar exactamente las 3 políticas que gestiona.
- **Vault 2.0 ya no permite `generate-root` anónimo**: hace falta una cuenta autorizada
  además del quórum de llaves. Por eso existe el usuario `emergencia`.

## Después de cada reinicio del CRC

Vault arranca sellado. Un solo paso arranca el CRC si hace falta y lo abre:

```powershell
.\herramientas\crc-arrancar.ps1          # -Forzar para stop+start siempre
```

Si el PC se **suspende** con el CRC encendido, al reanudar la VM sigue "Running" pero
OpenShift queda "Unreachable" (salto de reloj + daemon de red relanzado): el script lo
detecta y hace `crc stop` + `crc start`. Mejor aún: `crc stop` antes de suspender.

Mientras está sellado, ESO no puede refrescar, pero los Secrets ya creados siguen
ahí (`deletionPolicy: Retain`): las aplicaciones no caen.

## Instalación desde cero (clúster nuevo o sitio DR)

```powershell
oc apply -f plataforma/seguridad/00-operator-external-secrets.yaml   # repetir cuando el CSV esté Succeeded (crea ExternalSecretsConfig)
oc apply -f plataforma/seguridad/10-vault-app.yaml
oc apply -f plataforma/seguridad/15-vault-networkpolicy.yaml
# inicializar (guarda llaves FUERA del repo) y abrir:
oc exec -n nubebank-vault vault-0 -- vault operator init -key-shares=5 -key-threshold=3 -format=json > ..\secretos\vault-llaves.json
.\herramientas\vault-abrir.ps1
# configurar con el token raíz inicial (ÚNICA vez que se usa), por stdin:
$s = (Get-Content -Raw plataforma/seguridad/20-vault-configurar.sh) -replace "`r", ""
(Get-Content ..\secretos\vault-llaves.json -Raw | ConvertFrom-Json).root_token | oc exec -i -n nubebank-vault vault-0 -- sh -c $s
# crear usuarios operador y emergencia (contraseñas aleatorias en ..\secretos\vault-*.json, por stdin):
#   vault write auth/userpass/users/operador   password=- token_policies=nubebank-operador   token_ttl=1h  token_max_ttl=4h
#   vault write auth/userpass/users/emergencia password=- token_policies=nubebank-emergencia token_ttl=15m token_max_ttl=15m
# probar la vuelta atrás ANTES de revocar el raíz:
.\herramientas\vault-raiz-emergencia.ps1 -Probar
# revocar el raíz inicial (vault token revoke -self) y marcarlo como REVOCADO en vault-llaves.json
oc apply -f plataforma/seguridad/30-secretstore-nubebank-dev.yaml -f plataforma/seguridad/31-secretstore-nubebank-iam.yaml -f plataforma/seguridad/32-secretstore-nubebank-eventos.yaml
# cargar los valores en Vault como operador (vault kv put -mount=nubebank dev/<nombre> - , JSON por stdin)
```

## Rotación de la contraseña de la BD de cuentas (2026-12-02) — sin corte

1. Contraseña nueva aleatoria (nunca se muestra).
2. `ALTER ROLE` en PostgreSQL: las sesiones abiertas siguen vivas.
3. `vault kv patch` → **versión 2** (la 1 queda en el historial).
4. ESO actualizó el Secret en **57 s**.
5. `oc rollout restart deploy/cuentas` → siempre 1 de 2 réplicas atendiendo.
6. Verificación **por la red**: nueva → ACEPTADA; vieja → RECHAZADA. `/salud/listo` → `postgresql: ok`.

> Tropiezo instructivo: la primera verificación decía que la contraseña VIEJA también
> funcionaba. Era falso: se probó desde dentro del pod de PostgreSQL contra
> `127.0.0.1`, que en esta imagen es `trust` (no pide contraseña). Las pruebas de
> seguridad se hacen por el mismo camino que un atacante o un cliente real.

## Auditoría

```powershell
oc exec -n nubebank-vault vault-0 -- tail -n 50 /vault/audit/vault-audit.log
```

Cada lectura queda registrada con la identidad: `kubernetes-nubebank-dev-lector-vault`
(ESO, cada minuto) o `root` (administración). Los valores van como HMAC, nunca en claro.

## Decisiones y tropiezos

- **ESO de Red Hat aísla sus pods con deny-all**: cada proveedor se autoriza en
  `ExternalSecretsConfig.spec.controllerConfig.networkPolicies`. Sin eso: `context deadline exceeded`.
- **Imagen de Vault**: el nombre corto `hashicorp/vault` se resuelve contra el registro de
  Red Hat (etiqueta `2.0.4-ubi`, no `2.0.4`); Docker Hub cortaba la descarga en CRC.
- **`vault operator unseal -` no lee stdin** (toma "-" como llave): se usa `vault write sys/unseal key=-`.
- **Licencia**: Vault es BSL 1.1 (uso interno gratis, no open source). Alternativa compatible: OpenBao.

## Inventario: todos los secretos del banco (2026-12-02)

| Ruta en Vault | Secret(s) que alimenta | Lo pueden leer |
|---|---|---|
| `dev/postgresql-cuentas` · `-transferencias` · `-auditoria` | `postgresql-*-credenciales` (nubebank-dev) | dev |
| `dev/mongodb-clientes` | `mongodb-clientes-credenciales` (nubebank-dev) | dev |
| `dev/oidc/svc-cuentas` · `svc-transferencias` | `oidc-svc-*` (nubebank-dev) **y** `keycloak-realm-secretos` (nubebank-iam) | dev, iam |
| `dev/kafka/{auditoria,notificaciones,transferencias}` | `kafka-*` (nubebank-dev) **y** `kafka-*-clave` → KafkaUser (nubebank-eventos) | dev, eventos |
| `dev/keycloak/admin` · `usuarios-prueba` | `keycloak-admin`, `keycloak-realm-secretos` (nubebank-iam) | **solo** iam |

- **Una sola fuente de verdad**: los secretos que antes se COPIABAN a mano entre proyectos
  (OIDC en servicios y Keycloak; Kafka en Strimzi y servicios) ahora salen de la MISMA ruta.
  Antes Strimzi inventaba la contraseña de Kafka y se copiaba; ahora el KafkaUser la toma de Vault.
- **Mínimo privilegio probado**: un ExternalSecret en nubebank-dev que pide `dev/keycloak/admin`
  → `permission denied`, el Secret no se crea, y queda en la auditoría de Vault.
- **Migración sin corte**: los valores se copiaron tal cual (huellas idénticas antes/después),
  ESO adoptó los Secrets existentes y no hubo que reiniciar nada.

### Lo que NO está en Vault, a propósito

| Secret | Por qué |
|---|---|
| `almacen-s3-credenciales`, `k10-almacen-s3` (backups) | **Dependencia circular**: si se pierde el clúster (y con él Vault), hacen falta para restaurar… incluido Vault. Son credenciales de *break-glass*: se guardan fuera de la plataforma. |
| Llaves de apertura y token raíz de Vault | Obvio: son las llaves de la propia bóveda. Fuera del repo y del clúster. |
| Secrets de Kasten (`k10-*`, `kopia-tls-*`), de Strimzi (CA, usuarios generados), tokens de ServiceAccount | Los genera y rota la propia plataforma. |
| KafkaUser `admin-pruebas` | Superusuario solo para la CLI de pruebas; Strimzi genera su contraseña. |

## Pendiente
- Banco: Vault en HA (Raft, 3–5 réplicas), TLS, auto-unseal con HSM, y *dynamic secrets*
  (Vault crea un usuario de BD por aplicación con caducidad: no hay contraseñas fijas).

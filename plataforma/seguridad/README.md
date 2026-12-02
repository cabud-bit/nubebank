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
| `20-vault-configurar.sh` | Config idempotente: auditoría, KV v2 `nubebank/`, auth Kubernetes, política y rol de solo lectura | A mano (con el token raíz por stdin) |
| `30-secretstore-nubebank-dev.yaml` | ServiceAccount `lector-vault` + `SecretStore` del proyecto | A mano |
| `servicios/cuentas/openshift/05-secretos.yaml` | `ExternalSecret` de `postgresql-cuentas-credenciales` | **Argo CD** (está en Git) |
| `herramientas/vault-abrir.ps1` | Abre Vault tras reiniciar el CRC (3 de 5 llaves) | Tú, tras cada `crc start` |

## Llaves de Vault — FUERA del repositorio

`C:\Users\carlos\Claude\Openshift\secretos\vault-llaves.json` (5 llaves Shamir, umbral 3,
y el token raíz). **Nunca a Git.** En un banco cada llave la guarda una persona distinta,
o se usa *auto-unseal* con un HSM/KMS y no existen llaves en ningún PC.

Tras **cada reinicio del CRC** Vault arranca sellado:

```powershell
.\herramientas\vault-abrir.ps1
```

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
# configurar (token raíz por stdin):
$s = (Get-Content -Raw plataforma/seguridad/20-vault-configurar.sh) -replace "`r", ""
(Get-Content ..\secretos\vault-llaves.json -Raw | ConvertFrom-Json).root_token | oc exec -i -n nubebank-vault vault-0 -- sh -c $s
oc apply -f plataforma/seguridad/30-secretstore-nubebank-dev.yaml
# cargar los valores en Vault (vault kv put -mount=nubebank dev/<nombre> - , JSON por stdin)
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

- Dejar de usar el token raíz: crear un usuario/rol de administración y revocarlo.
- Banco: Vault en HA (Raft, 3–5 réplicas), TLS, auto-unseal con HSM, y *dynamic secrets*
  (Vault crea un usuario de BD por aplicación con caducidad: no hay contraseñas fijas).

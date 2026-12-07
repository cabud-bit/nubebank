# Fase 9 – Backup con Veeam Kasten

Kasten respalda **aplicaciones completas** (manifiestos + configuración + datos)
y las restaura en el mismo clúster o en otro (base del DR de fases futuras).

| Archivo | Qué es | Quién lo aplica |
|---|---|---|
| `00-permisos-argocd.yaml` | Permisos extra para que Argo CD instale Kasten (SCC, APIService, webhooks) | A mano, admin |
| `10-kasten-app.yaml` | Application de Argo CD: chart Helm de Kasten **9.0.11** fijado | A mano (como `gitops/aplicaciones.yaml`) |
| `20-almacen-s3.yaml` | Almacén S3 (Versity S3 Gateway) en `nubebank-almacen` | A mano |
| `25-script-bloqueo.yaml` | ConfigMap con el script compartido de inmutabilidad (`bloquear-volcado`) | A mano |
| `30-herramientas-postgresql.yaml` | Imagen `pg_dump` 15 (misma que el servidor) + `kando` + script | A mano |
| `35-herramientas-mongodb.yaml` | Imagen `mongodump` (mongo 7.0, mismo digest que el servidor) + `kando` + python3 + script | A mano |
| `40-perfil-ubicacion.yaml` | Location Profile → bucket inmutable `nubebank-backups` | A mano |
| `50-blueprint-postgresql.yaml` | Blueprint de volcado lógico + BlueprintBinding + NetworkPolicy | A mano |
| `55-blueprint-mongodb.yaml` | Blueprint `mongodump`/`mongorestore` + BlueprintBinding + NetworkPolicy | A mano |
| `60-politica-nubebank-dev.yaml` | Política diaria 02:00 UTC + exportación, retención 7/4/12 | A mano |

> Solo `10-kasten-app.yaml` (el producto) lo gestiona Argo CD. La configuración
> de backup se aplica a mano a propósito: si Argo CD tuviera un fallo, el
> backup no debe depender de él (y es lo PRIMERO que se reconstruye en un DR).

## Instalación desde cero (clúster nuevo o sitio DR)

```powershell
# 1. Kasten
oc apply -f plataforma/backup/00-permisos-argocd.yaml
oc apply -f plataforma/backup/10-kasten-app.yaml        # en DR: clusterName nubebank-dr

# 2. Credenciales del almacén (NO van en Git): mismas claves en los dos Secrets
$ak = "nubebank" + (-join ((97..122) | Get-Random -Count 8 | % {[char]$_}))
$sk = -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})
oc create namespace nubebank-almacen
oc create secret generic almacen-s3-credenciales -n nubebank-almacen --from-literal=access-key=$ak --from-literal=secret-key=$sk
oc create secret generic k10-almacen-s3 -n kasten-io --type=secrets.kanister.io/aws --from-literal=aws_access_key_id=$ak --from-literal=aws_secret_access_key=$sk

# 3. Almacén + bucket con Object Lock (solo se puede activar al CREAR el bucket)
oc apply -f plataforma/backup/20-almacen-s3.yaml
#    port-forward y PUT /nubebank-backups con cabecera x-amz-bucket-object-lock-enabled: true
#    (curl --aws-sigv4 "aws:amz:us-east-1:s3" --user "$ak:$sk" -X PUT -H ... http://localhost:17070/nubebank-backups)

# 4. Resto
oc apply -f plataforma/backup/25-script-bloqueo.yaml
oc apply -f plataforma/backup/30-herramientas-postgresql.yaml
oc apply -f plataforma/backup/35-herramientas-mongodb.yaml
oc apply -f plataforma/backup/40-perfil-ubicacion.yaml
oc apply -f plataforma/backup/50-blueprint-postgresql.yaml
oc apply -f plataforma/backup/55-blueprint-mongodb.yaml
oc apply -f plataforma/backup/60-politica-nubebank-dev.yaml
```

## Panel

`https://k10-route-kasten-io.apps-crc.testing/k10/` — entrar con el token de TU usuario
(queda registrado quién entró; necesita ser cluster-admin o del grupo `k10:admins`).
Con `admin.plataforma` (grupo `plataforma-admins` -> cluster-admin), login por Keycloak:

```powershell
oc login --web https://api.crc.testing:6443   # abre el navegador: usuario + contraseña + TOTP
oc whoami -t | Set-Clipboard                  # el token, al portapapeles (no a la pantalla)
```

El token caduca a los 15 min sin uso (8 h como máximo): al caducar, Kasten vuelve a pedirlo.

> Kasten 9 no crea una ServiceAccount única (cada servicio tiene la suya):
> no usar `oc create token k10-k10`, esa cuenta no existe.

La primera vez el panel pide **aceptar la licencia (EULA)** de Veeam: la acepta una persona.

## Simulacro de restauración (2026-12-02)

Restaurar `postgresql-cuentas` en un proyecto aparte (sin tocar producción) y comparar
una huella de los datos (filas + md5 del contenido de cada tabla):

```powershell
oc new-project nubebank-simulacro
oc policy add-role-to-group system:image-puller system:serviceaccounts:nubebank-simulacro -n nubebank-dev
# RestoreAction en nubebank-simulacro: subject = RestorePoint de nubebank-dev,
# filters.includeResources = statefulset + services + secret de postgresql-cuentas
```

| | cuentas | movimientos | huella md5 (cuentas / movimientos) |
|---|---|---|---|
| Producción | 7 | 7 739 | `e533b396…` / `8d284630…` |
| Restaurado | 7 | 7 739 | `e533b396…` / `8d284630…` ✅ idéntico |

- **RTO medido**: ~95 s (crear la BD + cargar el volcado de 336 KB).
- **Fallo encontrado y corregido**: la NetworkPolicy del almacén solo admitía
  `nubebank-dev`; la restauración en otro proyecto se quedaba colgada esperando al S3.
  Ahora admite los pods `nubebank.io/rol=backup` de cualquier proyecto.
  Por eso los simulacros son obligatorios: un backup no probado no es un backup.
- Al terminar: `oc delete project nubebank-simulacro` y quitar el rol image-puller.

### MongoDB (clientes)

Igual, pero Mongo es un **Deployment con un PVC independiente** (no un StatefulSet que
crea el suyo). Como la política excluye los PVC, antes de restaurar hay que crear el PVC
`mongodb-clientes-datos` vacío en el proyecto destino (en un DR real lo crea Argo CD
desde Git). Restaurar deployment + service + secret de `mongodb-clientes`.

| | colección `clientes.clientes` | huella md5 (EJSON ordenado por `_id`) |
|---|---|---|
| Producción | 7 documentos | `ca493378…` |
| Restaurado | 7 documentos | `ca493378…` ✅ idéntico |

- **RTO medido**: 24 s.
- Tropiezos: `python3-minimal` no trae `hmac` (el bloqueo falló → el backup falló, como
  debe); y al reconstruir una imagen con la MISMA etiqueta el nodo usaba la copia en
  caché → los blueprints llevan `imagePullPolicy: Always`.

## Inmutabilidad: qué está protegido y qué no

| Objeto en el S3 | Object Lock |
|---|---|
| Exportación de Kasten (repositorio Kopia: manifiestos + metadatos) | ✅ `COMPLIANCE` ~21 días (periodo + margen de mantenimiento de Kasten) |
| Volcados del blueprint (`.../postgresql/...sql.gz`, `.../mongodb/...archive.gz`) | ✅ `COMPLIANCE` 21 días, puesto por el propio blueprint |

`kando` sube los volcados SIN retención, así que el blueprint, justo después de
subirlos, les pone Object Lock (`PUT ?retention`) y lo **verifica** (`GET ?retention`).
Si no lo consigue, **el backup falla** (fallo cerrado): un backup "OK" sin proteger
daría falsa tranquilidad.

Decisiones y tropiezos (2026-12-02):
- Se descartó una regla de retención por defecto en el bucket: bloquearía también
  los ficheros internos que Kasten reescribe en su mantenimiento.
- La firma S3 (AWS SigV4) se hace en **Python con la librería estándar**. El `curl` de
  RHEL 9 (7.76) no añade `x-amz-content-sha256` y firma mal las peticiones `?retention`.
- Kasten entrega las credenciales como referencia al Secret (no `KeyPair`) y el JSON
  de `toJson .Profile` usa claves en minúscula: el script normaliza ambas cosas.

**Prueba**: borrar una versión de un volcado con las credenciales COMPLETAS del almacén →
`AccessDenied: object protected by object lock`; el volcado sigue ahí.

Quedan en el bucket volcados SIN bloqueo de los intentos fallidos de ese día
(sus backups se cancelaron; ninguna copia de Kasten los referencia). Son basura de
pruebas, no copias válidas.

> Ojo: en modo COMPLIANCE ni el admin del almacén puede borrar esas copias antes
> de la fecha. Es lo que se busca contra ransomware, pero ocupa disco hasta entonces.

## Limitaciones del lab (y qué haría un banco)

- **Sin snapshots de volumen**: el almacenamiento de CRC no los admite. Los datos de
  PostgreSQL y MongoDB se respaldan con volcado lógico (blueprints). En ODF/LVMS: snapshot + volcado.
- **El almacén S3 está en el mismo clúster**: si cae el clúster caen las copias. Banco:
  S3 en otro sitio, Object Lock en modo *compliance* y copia fuera de línea (3-2-1-1-0).
- **MongoDB sin replica set**: `mongodump` no puede usar `--oplog` (foto exacta a un instante).
  Banco: replica set + `--oplog`, o snapshot del volumen.
- **RPO 24 h**: el dinero exige RPO≈0 → replicación continua de la BD (fase 12).

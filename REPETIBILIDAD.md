# Repetibilidad: desplegar NubeBank en muchos clústeres (alumnos, DR)

**Objetivo:** con un clúster OpenShift vacío y un solo comando, obtener NubeBank completo
y **verificado**, igual en cada clúster. Cada pieza nueva del proyecto debe entrar en este
camino (instalación + verificación); nada de "aplicar a mano" que no esté aquí.

```bash
bash herramientas/instalar.sh     # instala (idempotente: repetir no cambia nada)
bash herramientas/verificar.sh    # 44 comprobaciones; salida 0 = verde
```

Estado (2026-12-03): **hecho**. Probado sobre el clúster de desarrollo: dos ejecuciones
seguidas del instalador → 0 cambios en la segunda, 0 reinicios de pods; `verificar.sh` 44/44.
Pendiente: una instalación sobre un CRC **recién creado** (`crc delete`), que es la prueba
definitiva (ver §6).

## 1. Fases del instalador (`herramientas/instalar.sh`)

Cada fase espera a lo anterior (CSV `Succeeded`, CRDs, namespaces, pods): nada de `sleep` a ciegas.

| Fase | Qué hace |
|---|---|
| `entorno` | ConfigMap `nubebank-entorno`: dominio (de `ingresses.config/cluster`), repo Git, perfil, piezas omitidas |
| `operadores` | Pipelines, GitOps, Kafka, Service Mesh 3, External Secrets (+ Compliance) |
| `cluster` | OVN `routingViaHost` (solo si falta), Tekton Chains, recursos de Argo CD, plugins de consola, grupo de admins de Argo, monitoreo de aplicaciones + dashboard |
| `permisos_argo` | Lo que Argo CD no puede darse a sí mismo (mesh, Kasten) |
| `proyecto` | `nubebank-dev` con cuota; `nubebank-iam` y `nubebank-eventos` etiquetados; realm de Keycloak |
| `aplicaciones` | Applications de Argo CD (plantillas con repo y perfil de este clúster), Vault, Kasten |
| `vault` | NetworkPolicy, init + unseal + configuración + operador/emergencia + secretos aleatorios, **revoca el raíz**; SecretStores; fuerza la sincronización de ExternalSecrets |
| `firmas` | ClusterImagePolicy con la clave pública de Chains de **este** clúster |
| `admision` | ValidatingAdmissionPolicy de identidades del mesh |
| `imagenes` | Encola la primera construcción de los 5 servicios (el disparador de CI las lanza de una en una) |
| `kasten` | Credenciales S3 generadas, almacén, bucket con Object Lock, blueprints, política |
| `cumplimiento` | Escaneo PCI-DSS (+ NetworkPolicy de hostpath-provisioner si existe) |

## 2. Lo que vive en Git (igual para todos)

| Application | Qué despliega |
|---|---|
| `nubebank-servicios` | Kustomize en la raíz (`kustomization.yaml`) + componente de perfil (`perfiles/alumno`): servicios, BDs, gateway, SAs, NetworkPolicies, mTLS, AuthorizationPolicy, PDBs, monitoreo, HPA, pipeline CI |
| `nubebank-plataforma` | Keycloak, Kafka, topics/usuarios, ExternalSecrets de iam/eventos |
| `nubebank-mesh` | Plano de control del mesh (istiod, istio-cni, ztunnel) |
| `vault`, `kasten` | Charts Helm |

## 3. Lo que NACE en cada clúster (lo genera el instalador, nunca va a Git)

| Pieza | Cómo |
|---|---|
| Dominio de las Routes | Leído del clúster → `URL_PUBLICA`, `OIDC_ISSUER`, `KC_HOSTNAME` (ConfigMap `nubebank-entorno`). El código no tiene valor por defecto: falla si falta |
| Repositorio Git | `git remote` del clon (cada alumno, su fork) → `repoURL` de las Applications y el disparador de CI |
| Clave de firma | Chains la genera en `signing-secrets`; el instalador copia la **pública** a la ClusterImagePolicy. Una clave común obligaría a repartir la privada |
| Vault | 5 llaves Shamir + credenciales de operador/emergencia → `../secretos/` (fuera del repo). Raíz revocado |
| Contraseñas (BDs, Kafka, Keycloak, OIDC, usuarios de prueba) | Aleatorias, solo en Vault (los usuarios de prueba también en `../secretos/usuarios-prueba.json`) |
| Credenciales S3 de Kasten | Aleatorias, en dos Secrets del clúster |

## 4. Perfiles y piezas opcionales

- `--perfil alumno` (por defecto en un clúster nuevo): 1 réplica, HPA mín. 1, sin PDBs. La
  seguridad es **idéntica** al perfil completo. `--perfil completo`: réplicas de producción.
- `--sin kasten,cumplimiento,monitoreo`: piezas que no se instalan. Ambos se recuerdan en el clúster.

## 5. Servidores (RHEL en Proxmox)

`servidor/crc.yml` (Ansible, solo módulos builtin): valida la VM (KVM anidado, RAM, disco),
instala CRC con versión fijada y sha256, ejecuta `instalar.sh` y repite `verificar.sh` hasta
verde. Acceso solo por SSH + túnel SOCKS. Ver [servidor/README.md](servidor/README.md).

## 6. Particular de CRC

- Portátil de 32 GB: `crc config set memory 20480`, `cpus 8`, `disk-size 100`,
  `enable-cluster-monitoring true` (ver README).
- La NetworkPolicy de `hostpath-provisioner` solo se aplica si existe ese componente.
- Suspender el PC deja OpenShift "Unreachable": `herramientas/crc-arrancar.ps1`.

## 7. Verificación (`herramientas/verificar.sh`)

- [x] Argo: todas las Applications `Synced Healthy`
- [x] Deployments/StatefulSets listos; Kafka `Ready`
- [x] Vault abierto; ExternalSecrets sincronizados
- [x] Route → gateway 200; API sin token 401; emisor de Keycloak = `OIDC_ISSUER`; consola admin de Keycloak cerrada
- [x] mTLS STRICT: intruso fuera del mesh sin respuesta
- [x] AuthorizationPolicy: intruso dentro del mesh con `sa/default` sin respuesta
  (con **control positivo**: `sa/backup-bd` sí conecta → la prueba es válida)
- [x] Control de admisión: `herramientas/probar-admision.sh` (18 casos)
- [x] ClusterImagePolicy con la clave de este clúster; servicios desplegados por digest
- [x] Prometheus `up=1` en todos los objetivos
- [x] Backup: CronJob y última ejecución de Kasten (AVISO si aún no han corrido)

**Prueba definitiva pendiente:** `crc delete` + `crc start` + `instalar.sh` + `verificar.sh` en
verde, sin tocar nada a mano. Antes: copia de `../secretos/` y un backup verificado.

# Firma de imágenes y procedencia (Tekton Chains) — fase 10

**Problema**: ¿cómo sabe el banco que la imagen que corre en producción es la que
construyó SU pipeline a partir de SU código, y que nadie la cambió por el camino
(registro comprometido, alguien que sube una imagen a mano, dependencia envenenada)?

**Solución**: cada vez que el pipeline construye una imagen, Tekton Chains:

1. **la firma** con la clave del banco → etiqueta `sha256-<digest>.sig` en el registro;
2. genera y firma su **procedencia SLSA** (in-toto): qué pipeline, qué pasos, qué
   imágenes base y **qué commit de Git** → etiqueta `sha256-<digest>.att`.

```
GitHub (commit) ─► Tekton: clonar → verificar → construir ─► imagen@sha256:...
                                          │ IMAGE_URL / IMAGE_DIGEST / CHAINS-GIT_*
                                          ▼
                              Tekton Chains: firma + procedencia (.sig / .att)
```

| Pieza | Dónde |
|---|---|
| Config de Chains (patch del TektonConfig) | `30-tekton-chains.yaml` |
| La Task declara la imagen y el commit | `10-pipeline.yaml` (`nubebank-construir`: resultados `IMAGE_URL`, `IMAGE_DIGEST`, `CHAINS-GIT_URL`, `CHAINS-GIT_COMMIT`) |
| Clave pública (para verificar; se puede compartir) | `cosign.pub` en el mismo Secret. Es **distinta en cada clúster**: no está en Git |
| Clave privada | Secret `openshift-pipelines/signing-secrets` (cifrado en etcd, AES-GCM) |

## Verificar una imagen

`cosign` en un pod (imagen oficial de Red Hat Trusted Artifact Signer), con la clave pública:

```powershell
$img = oc get pods -n nubebank-dev -l app.kubernetes.io/name=clientes -o jsonpath='{.items[0].status.containerStatuses[0].imageID}'
$pub = oc get secret signing-secrets -n openshift-pipelines -o jsonpath='{.data.cosign\.pub}' | ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }
oc run verificar-firma -n nubebank-dev --rm -i --restart=Never --image=registry.redhat.io/rhtas/cosign-rhel9:1.5.1 `
  --env="CLAVE=$pub" --env="IMG=$img" --command -- sh -c '
  printf "%s" "$CLAVE" > /tmp/k.pub
  export SSL_CERT_FILE=/var/run/secrets/kubernetes.io/serviceaccount/service-ca.crt
  T=$(cat /var/run/secrets/kubernetes.io/serviceaccount/token)
  cosign verify             --key /tmp/k.pub --insecure-ignore-tlog=true --registry-username=sa --registry-password=$T "$IMG"
  cosign verify-attestation --key /tmp/k.pub --insecure-ignore-tlog=true --registry-username=sa --registry-password=$T --type slsaprovenance "$IMG"'
```

(`--insecure-ignore-tlog`: no usamos el registro de transparencia PÚBLICO de sigstore;
un banco no publica en Internet qué software construye. En producción: Rekor propio
con Red Hat Trusted Artifact Signer.)

## Resultado de la prueba (2026-12-02)

| Imagen | Firma | Procedencia |
|---|---|---|
| `clientes@sha256:8b8eb103…` (pipeline con Chains) | ✅ VÁLIDA | ✅ VÁLIDA: `git+https://github.com/cabud-bit/nubebank.git` commit `45a6eab…`, imágenes base `openshift/nodejs` y `openshift/cli` |
| `cuentas` (construida ANTES de activar Chains) | ❌ `no signatures found` | — |

## Exigir la firma: `ClusterImagePolicy` (2026-12-02)

`plataforma/seguridad/40-politica-imagenes-firmadas.yaml`: el **nodo (CRI-O) se niega a
descargar** una imagen de los servicios si no lleva una firma válida de nuestra clave.

Pasos que se siguieron (el orden importa):

1. Reconstruir y firmar los 5 servicios con el pipeline. Por el camino, el pipeline se
   **detuvo** en 3 servicios: 2 avisos nuevos de `tar` publicados ese día. Se aceptaron
   explícitamente (`excepciones-auditoria.json`, campo `historial`) — el control de la
   fase 7 funcionó como debía.
2. Verificar con cosign que **lo que corre** en los 5 servicios está firmado (commit en la procedencia).
3. Consultar el impacto ANTES de aplicar: `machineconfiguration cluster` → cambios en
   `/etc/containers/policy.json` y `registries.d` = **solo recargar CRI-O**. Comprobado: mismo
   `bootID` del nodo, sin drenar.
4. Aplicar y probar con `imagePullPolicy: Always`:

| Prueba | Resultado |
|---|---|
| Imagen firmada de `clientes` | ✅ arranca |
| Imagen antigua de `clientes` sin firma (sigue en el registro) | ❌ `Source image rejected: A signature was required, but no signature exists` |
| Imágenes de herramientas de backup (fuera del alcance) | ✅ siguen funcionando |

**Tropiezo instructivo**: con `matchPolicy: MatchRepoDigestOrExact` el nodo rechazó también la
imagen FIRMADA (`Signature for identity "…/clientes" is not accepted`), aunque cosign la daba
por buena. Chains firma con la identidad "solo repositorio" (sin etiqueta) y esa comprobación
de CRI-O exige etiqueta o digest en la identidad. Se cambió a `MatchRepository` (el digest
se sigue verificando contra la firma). Lección: **verificar con la misma herramienta que
aplicará la política**, no solo con cosign; y probar con `imagePullPolicy: Always`, porque
una imagen ya en la caché del nodo no se vuelve a verificar.

## Construir en `nubebank-ci`, ejecutar en `nubebank-dev` (2026-12-04)

Los builds (buildah, pods privilegiados) salieron del proyecto del banco a `nubebank-ci`
(`01-proyecto-ci.yaml`). El pipeline ya no "despliega": **promueve**.

```
nubebank-ci:  clonar-y-verificar ─► construir (Chains firma: identidad …/nubebank-ci/<svc>)
                                       │
                                       ▼ promover: espera la firma y copia con oc tag
nubebank-dev: <svc>:sha256-<hex>.sig + .att ─► <svc>:<commit> ─► <svc>:latest ─► image trigger ─► rollout
```

Dos trampas, y cómo se resolvieron:

1. **La identidad firmada no coincide con el repositorio del que se descarga.** La firma
   dice `…/nubebank-ci/cuentas`; el nodo descarga `…/nubebank-dev/cuentas`. Con
   `MatchRepository`, rechazo. `RemapIdentity` parecía lo natural, pero compara como
   `MatchRepoDigestOrExact`, que ya sabíamos que rechaza las identidades de Chains (ver arriba).
   Solución: `ExactRepository` (**"en dev/cuentas solo valen firmas de ci/cuentas"**). Admite
   un único repositorio → **una `ClusterImagePolicy` por servicio**.
2. **CRI-O busca la firma en el repositorio del que descarga.** Promover = copiar la imagen
   **y** su firma (`sha256-<hex>.sig`), con `--reference-policy=local` para que el Deployment
   descargue de `nubebank-dev` (el repositorio vigilado) y no de `nubebank-ci`. De paso se
   cerró una carrera que existía antes: el Deployment se actualizaba en cuanto terminaba el
   build, a veces **antes** de que Chains firmara. Ahora se promueve solo con la firma presente.

Pruebas (directamente contra CRI-O, `crictl pull` en el nodo):

| Imagen | Resultado |
|---|---|
| `nubebank-dev/cuentas@9ccf8c27…` (construida en ci, promovida con su firma) | ✅ descargada y en ejecución |
| `nubebank-dev/cuentas@424cc6ab…` (antigua, firmada como `…/nubebank-dev/cuentas`) | ❌ `SignatureValidationFailed: Signature for identity "…/nubebank-dev/cuentas" …` |

Consecuencia del segundo resultado: al cambiar la política, **todas** las imágenes
anteriores dejan de poder descargarse (siguen corriendo desde la caché del nodo). Por eso,
justo después de aplicar la política, se reconstruyeron los 6 servicios con el pipeline nuevo.

## Pendiente

- **Control en la admisión** (RHACS o sigstore policy-controller): CRI-O verifica al descargar;
  una imagen ya cacheada en el nodo no se re-verifica. La admisión rechazaría el pod antes.
- Clave privada en un KMS/HSM (Vault transit: `signers.kms.kmsref: hashivault://...`) o
  *keyless* con Red Hat Trusted Artifact Signer, para que la privada no exista en un Secret.
- Las imágenes de herramientas de backup (`herramientas-backup-*`) se construyen con
  BuildConfig directo, fuera del pipeline: no se firman.

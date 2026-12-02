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
| Clave pública (para verificar; se puede compartir) | `cosign.pub` |
| Clave privada | Secret `openshift-pipelines/signing-secrets` (cifrado en etcd, AES-GCM) |

## Verificar una imagen

`cosign` en un pod (imagen oficial de Red Hat Trusted Artifact Signer), con la clave pública:

```powershell
$img = oc get pods -n nubebank-dev -l app.kubernetes.io/name=clientes -o jsonpath='{.items[0].status.containerStatuses[0].imageID}'
$pub = Get-Content plataforma/cicd/cosign.pub -Raw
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

## Pendiente

- **Exigir la firma al desplegar** (`ClusterImagePolicy`, disponible en este OpenShift): el
  nodo se negaría a ejecutar imágenes de los servicios sin firma válida. Antes hay que
  reconstruir los 5 servicios con el pipeline (hoy solo `clientes` está firmada) y
  comprobar si aplicar la política drena el nodo (en CRC = todo el clúster).
- Clave privada en un KMS/HSM (Vault transit: `signers.kms.kmsref: hashivault://...`) o
  *keyless* con Red Hat Trusted Artifact Signer, para que la privada no exista en un Secret.
- Las imágenes de herramientas de backup (`herramientas-backup-*`) se construyen con
  BuildConfig directo, fuera del pipeline: no se firman.

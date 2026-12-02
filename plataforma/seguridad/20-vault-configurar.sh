#!/bin/sh
# =====================================================================
#  Fase 10 - Configuración de Vault (idempotente: se puede repetir)
# =====================================================================
# Se ejecuta DENTRO del pod vault-0 con el token raíz por stdin:
#   (Get-Content ..\secretos\vault-llaves.json | ConvertFrom-Json).root_token |
#     oc exec -i -n nubebank-vault vault-0 -- sh -c "$(Get-Content -Raw plataforma/seguridad/20-vault-configurar.sh)"
#
#   1. Audit log: Vault registra cada acceso (quién, qué ruta, cuándo). Los
#      valores de los secretos NO se escriben en claro (van como HMAC).
#   2. Motor KV v2 en "nubebank/": guarda VERSIONES de cada secreto (se puede
#      ver el historial y volver a una versión anterior).
#   3. Auth Kubernetes: un pod demuestra quién es con el token de su
#      ServiceAccount; no hay contraseñas para entrar a Vault.
#   4. Mínimo privilegio: un rol por proyecto (dev, iam, eventos), cada uno
#      solo LEE sus rutas y solo lo usa la ServiceAccount "lector-vault" de ese proyecto.
set -eu
VAULT_TOKEN=$(tr -d '\r\n')       # token raíz por stdin (no queda en argumentos)
export VAULT_TOKEN

# 1. Auditoría (en el disco de auditoría del chart: /vault/audit)
vault audit list 2>/dev/null | grep -q '^file/' \
  || vault audit enable file file_path=/vault/audit/vault-audit.log

# 2. Secretos versionados
vault secrets list | grep -q '^nubebank/' \
  || vault secrets enable -path=nubebank -version=2 kv
vault write nubebank/config max_versions=10 >/dev/null     # historial: 10 versiones

# 3. Autenticación con ServiceAccounts de Kubernetes
vault auth list | grep -q '^kubernetes/' || vault auth enable kubernetes
vault write auth/kubernetes/config kubernetes_host=https://kubernetes.default.svc:443 >/dev/null

# 4. Políticas de SOLO LECTURA por proyecto (mínimo privilegio).
#    Todo es del entorno DEV ("dev/..."), pero cada proyecto lee solo lo suyo:
#      nubebank-dev     -> BDs de sus servicios, clientes OIDC, usuarios Kafka
#      nubebank-iam     -> admin de Keycloak, usuarios de prueba, clientes OIDC
#      nubebank-eventos -> usuarios Kafka
#    (La contraseña de admin de Keycloak NO la puede leer nubebank-dev.)
vault policy write nubebank-dev-lectura - <<'POL'
path "nubebank/data/dev/postgresql-*" { capabilities = ["read"] }
path "nubebank/data/dev/mongodb-*"    { capabilities = ["read"] }
path "nubebank/data/dev/oidc/*"       { capabilities = ["read"] }
path "nubebank/data/dev/kafka/*"      { capabilities = ["read"] }
POL
vault policy write nubebank-iam-lectura - <<'POL'
path "nubebank/data/dev/keycloak/*"   { capabilities = ["read"] }
path "nubebank/data/dev/oidc/*"       { capabilities = ["read"] }
POL
vault policy write nubebank-eventos-lectura - <<'POL'
path "nubebank/data/dev/kafka/*"      { capabilities = ["read"] }
POL

# Un rol por proyecto: solo la ServiceAccount "lector-vault" de ESE proyecto,
# con tokens de 15 min y audience "vault".
for p in dev iam eventos; do
  vault write auth/kubernetes/role/nubebank-$p \
    bound_service_account_names=lector-vault \
    bound_service_account_namespaces=nubebank-$p \
    audience=vault \
    token_policies=nubebank-$p-lectura \
    token_ttl=15m token_max_ttl=1h >/dev/null
done

echo "Vault configurado:"
vault audit list
vault secrets list | grep '^nubebank/'
vault list auth/kubernetes/role
for p in dev iam eventos; do echo "--- nubebank-$p-lectura"; vault policy read nubebank-$p-lectura; done

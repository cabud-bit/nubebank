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
#   4. Mínimo privilegio: el rol "nubebank-dev" solo puede LEER nubebank/dev/*
#      y solo lo usa la ServiceAccount "lector-vault" del proyecto nubebank-dev.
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

# 4. Política y rol de solo lectura para DEV
vault policy write nubebank-dev-lectura - <<'POL'
# Solo LEER los secretos de DEV. Nada de escribir, borrar ni listar otros entornos.
path "nubebank/data/dev/*" {
  capabilities = ["read"]
}
POL
vault write auth/kubernetes/role/nubebank-dev \
  bound_service_account_names=lector-vault \
  bound_service_account_namespaces=nubebank-dev \
  audience=vault \
  token_policies=nubebank-dev-lectura \
  token_ttl=15m token_max_ttl=1h >/dev/null

echo "Vault configurado:"
vault audit list
vault secrets list | grep '^nubebank/'
vault read -format=json auth/kubernetes/role/nubebank-dev | grep -E '"(bound_service_account_names|bound_service_account_namespaces|token_policies|audience)"' -A1 | grep -v '^--'

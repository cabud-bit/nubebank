#!/bin/sh
# =====================================================================
#  Fase 10 - Configuración de Vault (idempotente: se puede repetir)
# =====================================================================
# Se ejecuta DENTRO del pod vault-0 con un token por stdin. Día a día, el del
# OPERADOR (el raíz está revocado); en la instalación inicial, el raíz:
#   (Get-Content ..\secretos\vault-llaves.json | ConvertFrom-Json).root_token |
#     oc exec -i -n nubebank-vault vault-0 -- sh -c "$(Get-Content -Raw plataforma/seguridad/20-vault-configurar.sh)"
#
#   1. Audit log: Vault registra cada acceso (quién, qué ruta, cuándo). Los
#      valores de los secretos NO se escriben en claro (van como HMAC).
#   2. Motor KV v2 en "nubebank/": guarda VERSIONES de cada secreto (se puede
#      ver el historial y volver a una versión anterior).
#   3. Auth Kubernetes: un pod demuestra quién es con el token de su
#      ServiceAccount; no hay contraseñas para entrar a Vault.
#   4. Mínimo privilegio: un rol por proyecto (dev, iam, eventos, operacion), cada uno
#      solo LEE sus rutas y solo lo usa la ServiceAccount "lector-vault" de ese proyecto.
set -eu
VAULT_TOKEN=$(tr -d '\r\n')       # token (operador o raíz) por stdin: no queda en argumentos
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
#      nubebank-operacion -> SOLO la contraseña del cliente sintético (consola
#                            de operación, pruebas extremo a extremo). Una ruta
#                            exacta, sin comodín: no ve nada más de Keycloak.
vault policy write nubebank-operacion-lectura - <<'POL'
path "nubebank/data/dev/keycloak/sintetico" { capabilities = ["read"] }
POL

# Un rol por proyecto: solo la ServiceAccount "lector-vault" de ESE proyecto,
# con tokens de 15 min y audience "vault".
for p in dev iam eventos operacion; do
  vault write auth/kubernetes/role/nubebank-$p \
    bound_service_account_names=lector-vault \
    bound_service_account_namespaces=nubebank-$p \
    audience=vault \
    token_policies=nubebank-$p-lectura \
    token_ttl=15m token_max_ttl=1h >/dev/null
done

# 5. Administración SIN token raíz: usuario "operador" (userpass) con una
#    política acotada. El token raíz se REVOCA tras la instalación; en una
#    emergencia se regenera con 3 de las 5 llaves (vault operator generate-root).
#    Banco: login de personas por OIDC (Keycloak) + MFA, nunca userpass.
vault auth list | grep -q '^userpass/' || vault auth enable userpass
# El operador NO puede reescribir su propia política: solo se aplica cuando
# ejecuta este script alguien con permiso (raíz: instalación o emergencia).
if vault token capabilities sys/policies/acl/nubebank-operador | grep -qw deny; then
  echo "Política nubebank-operador: omitida (este token no puede modificarla)"
else
vault policy write nubebank-operador - <<'POL'
# --- Secretos del banco: gestión completa (con historial de versiones)
path "nubebank/*"                       { capabilities = ["create", "read", "update", "patch", "delete", "list"] }

# --- SOLO las tres políticas de lectura de los proyectos (LISTA DE PERMITIDOS).
#     Antes era "sys/policies/acl/*" menos la suya: dejaba editar "default",
#     que llevan TODOS los tokens -> el operador podía darse poder total.
#     En seguridad se enumera lo permitido, no lo prohibido.
path "sys/policies/acl/nubebank-dev-lectura"     { capabilities = ["create", "read", "update"] }
path "sys/policies/acl/nubebank-iam-lectura"     { capabilities = ["create", "read", "update"] }
path "sys/policies/acl/nubebank-eventos-lectura" { capabilities = ["create", "read", "update"] }
path "sys/policies/acl/nubebank-operacion-lectura" { capabilities = ["create", "read", "update"] }
path "sys/policies/acl"                          { capabilities = ["list"] }

# --- Roles de Kubernetes: solo pueden recibir las políticas de LECTURA
#     (no se puede crear un rol que entregue "root" ni "nubebank-operador").
path "auth/kubernetes/role/*" {
  capabilities = ["create", "read", "update", "list"]
  allowed_parameters = {
    "token_policies" = ["nubebank-dev-lectura", "nubebank-iam-lectura", "nubebank-eventos-lectura", "nubebank-operacion-lectura"]
    "*" = []
  }
}
path "auth/kubernetes/role"             { capabilities = ["list"] }
path "auth/kubernetes/config"           { capabilities = ["read", "update"] }

# --- Consultar (no cambiar) la configuración de Vault
path "sys/mounts"                       { capabilities = ["read"] }
path "sys/auth"                         { capabilities = ["read"] }
# Ver qué auditoría hay (listarla exige "sudo"), pero NO desactivarla:
# borrar sys/audit/<x> no está permitido -> nadie tapa sus propias huellas.
path "sys/audit"                        { capabilities = ["read", "sudo"] }
POL
fi

# 6. Cuenta de EMERGENCIA (rotura de cristal): SOLO puede iniciar la
#    regeneración del token raíz. Sola no sirve de nada: además hacen falta
#    3 de las 5 llaves. (Vault 2.0 ya no permite hacerlo de forma anónima.)
#    Banco: su credencial va en sobre cerrado / caja fuerte, y cada uso se audita.
if vault token capabilities sys/policies/acl/nubebank-emergencia | grep -qw deny; then
  echo "Política nubebank-emergencia: omitida (este token no puede modificarla)"
else
vault policy write nubebank-emergencia - <<'POL'
path "sys/generate-root/attempt" { capabilities = ["create", "read", "update", "delete", "sudo"] }
path "sys/generate-root/update"  { capabilities = ["create", "update", "sudo"] }
POL
fi

echo "Vault configurado:"
vault audit list
vault secrets list | grep '^nubebank/'
vault list auth/kubernetes/role
vault auth list | grep -E "^(kubernetes|userpass)/"
vault policy list | grep nubebank

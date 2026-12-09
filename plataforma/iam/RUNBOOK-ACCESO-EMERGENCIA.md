# Runbook: entrar al clúster cuando Keycloak no funciona (break-glass)

**Alertas que traen aquí:** `NubeBankKeycloakCaido`, `NubeBankKeycloakDesaparecido`
(critical) y `NubeBankKeycloakReiniciando` (warning). Las tres están en `70-alertas.yaml`.

## Por qué existe este runbook

El login de OpenShift tiene **un solo proveedor**: Keycloak, realm `operaciones`
(ver `60-oauth-keycloak.yaml`). Se borraron `htpasswd` y `kubeadmin` a propósito,
para que todo acceso humano pase por MFA y quede auditado con nombre propio.

Pero Keycloak corre **dentro** del mismo clúster que protege. Si no levanta:

| Qué | ¿Funciona? |
|---|---|
| Consola web de OpenShift (login nuevo) | **No** |
| `oc login` con usuario de Keycloak | **No** |
| Sesiones ya abiertas | Sí, hasta que caduquen: 15 min sin uso, 8 h como máximo |
| Login de clientes en la banca | **No** (realm `nubebank`) |
| Apps ya en marcha y tokens ya emitidos | Sí, hasta que caduquen |
| **Acceso de emergencia (certificado)** | **Sí**: no pasa por OAuth ni por Keycloak |

## 1. Entrar con el acceso de emergencia

El kubeconfig de administrador de CRC se autentica con un **certificado de
cliente** (`CN=system:admin`, `O=system:masters`). El API server lo valida por
sí mismo, sin el servidor OAuth ni Keycloak. Vence en 2036.

```powershell
# Copia creada por crc-arrancar.ps1. Si no existe:
#   Copy-Item "$HOME\.crc\machines\crc\kubeconfig" "$HOME\.kube\crc-admin"
# (no uses el archivo interno directamente: "crc stop" lo vacía)
$env:KUBECONFIG = "$HOME\.kube\crc-admin"
oc whoami        # -> system:admin
```

Solo afecta a **esa** ventana de PowerShell. Ciérrala al terminar.

> **Es la llave maestra.** `system:masters` se salta todo el RBAC y no se puede
> revocar sin rotar la CA del clúster. Úsalo solo para recuperar el acceso
> normal, no para trabajar a diario. Lo que hagas con él queda en la auditoría
> del API server como `system:admin`, **sin tu nombre**: anota en la bitácora
> quién lo usó, cuándo y para qué.

## 2. Diagnóstico (de lo más probable a lo menos)

```powershell
oc get pods,events -n nubebank-iam --sort-by=.lastTimestamp
oc logs deploy/keycloak -n nubebank-iam --tail=100
oc logs deploy/keycloak -n nubebank-iam --previous --tail=100   # si se reinició
```

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| Pod `CreateContainerConfigError`, falta `keycloak-admin` o `keycloak-realm-secretos` | Vault **sellado** tras reiniciar el CRC: External Secrets no pudo crear o refrescar los Secrets | `.\herramientas\vault-abrir.ps1`, luego `oc get externalsecret -n nubebank-iam` |
| Pod `Pending` | El PVC `keycloak-datos` no se monta, o falta CPU o memoria en el nodo | `oc describe pod -n nubebank-iam`, `oc get pvc -n nubebank-iam` |
| `CrashLoopBackOff`, el log habla del realm o de un `${PLACEHOLDER}` | Error en `realm-*.json` o falta una variable en `keycloak-realm-secretos` | Corregir en Git; el ConfigMap `keycloak-realm` lo regenera `instalar.sh` |
| `CrashLoopBackOff`, `OOMKilled` | Memoria insuficiente | Ver `resources` en `keycloak.yaml` |
| Pod `Running` y sin `Ready` | `/auth/health/ready` falla: base de datos (dev-file) dañada o arranque lento | Esperar al `startupProbe`; si persiste, revisar los logs |
| No existe el Deployment | Borrado, o la app de Argo `nubebank-plataforma` no sincroniza | `oc get application nubebank-plataforma -n openshift-gitops` |
| Keycloak `Ready` pero la consola no deja entrar | Falta `sso.apps-crc.testing` en el archivo `hosts`: CRC solo añade las Routes con `spec.host` y las `sso-*` usan `subdomain` | Añadir como administrador `127.0.0.1 sso.apps-crc.testing` a `C:\Windows\System32\drivers\etc\hosts`, **fuera** de la sección `# Added by CRC` … `# End of CRC section`: `crc start` reescribe esa sección y borra lo que haya dentro (pasó el 2026-12-07). Ver el comando debajo de esta tabla. `herramientas\crc-arrancar.ps1` avisa si falta |

Añadir la entrada de `sso` al final del `hosts`, fuera de la sección de CRC
(PowerShell **como administrador**):

```powershell
Add-Content -Path C:\Windows\System32\drivers\etc\hosts -Value "`r`n127.0.0.1        sso.apps-crc.testing"
```

Comprobar que Keycloak responde de verdad, desde fuera:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://sso.apps-crc.testing/auth/realms/operaciones/.well-known/openid-configuration
# 200 = la puerta está abierta
```

## 3. Recuperar

- **No borres el PVC `keycloak-datos`** para "empezar limpio". Ahí están los
  TOTP ya enrolados y las contraseñas cambiadas. El realm se reimporta, pero
  cada persona tendría que volver a configurar su MFA.
- Reiniciar el pod es seguro: `oc rollout restart deploy/keycloak -n nubebank-iam`.
- Si el cambio viene de Git, Argo (selfHeal) lo volverá a aplicar. Corrige en
  Git, no a mano en el clúster.

## 4. Cerrar

1. Entrar a la consola de OpenShift con tu usuario normal (`admin.plataforma`)
   para confirmar que el acceso normal funciona.
2. Cerrar la ventana de PowerShell con el `KUBECONFIG` de emergencia.
3. Bitácora: quién usó el acceso de emergencia, cuándo, qué se hizo y la causa raíz.

## Cómo se haría en producción (pendiente, fase DR)

- **La identidad de operación, fuera del clúster que protege**: IdP corporativo
  (Entra ID o AD) o un Keycloak en un clúster de gestión aparte. El Keycloak del
  clúster atendería solo a los clientes del banco.
- **Keycloak en alta disponibilidad**: 2–3 réplicas con PodDisruptionBudget y
  una base de datos replicada (hoy: 1 réplica y `dev-file`).
- **Break-glass custodiado**: el kubeconfig con certificado, en una bóveda
  fuera de línea con doble custodia, más una alerta cuando se use (auditoría
  del API server con `user.username == "system:admin"`).
- **Opcional**: un proveedor htpasswd de respaldo con un único usuario de
  emergencia, sin permisos propios, para que la consola web siga accesible.

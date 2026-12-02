# Fase 10 – Cumplimiento PCI-DSS 4.0 con el Compliance Operator

El auditor de un banco no pide "cero fallos": pide que **cada control tenga un estado
conocido** — cumplido, remediado, planificado o riesgo aceptado y justificado. Esta
carpeta es esa evidencia.

| Archivo | Qué es |
|---|---|
| `00-operator-compliance.yaml` | Compliance Operator v1.10 (Red Hat), canal `stable` |
| `10-escaneo-pci-dss.yaml` | Escaneo semanal (domingo 04:00 UTC) de los perfiles `ocp4-pci-dss-4-0` (plataforma) y `ocp4-pci-dss-node-4-0` (nodo). **Sin remediaciones automáticas**: todo cambio se revisa |

```powershell
oc apply -f plataforma/cumplimiento/00-operator-compliance.yaml
oc apply -f plataforma/cumplimiento/10-escaneo-pci-dss.yaml       # cuando el CSV esté Succeeded
# ver resultados
oc get compliancescan -n openshift-compliance
oc get compliancecheckresults -n openshift-compliance -l compliance.openshift.io/check-status=FAIL
# volver a escanear a mano
oc annotate compliancescan ocp4-pci-dss-4-0 -n openshift-compliance compliance.openshift.io/rescan= --overwrite
```

## Resultados (2026-12-02)

| | Controles | PASS | FAIL (alta / media) | MANUAL |
|---|---|---|---|---|
| Primer escaneo | 222 | 180 | 20 (3 / 17) | 22 |
| Tras remediar | 222 | **183** | **17 (3 / 14)** | 22 |

## Remediado (3)

| Control | Requisito PCI-DSS 4.0 | Cambio | Verificación |
|---|---|---|---|
| `api-server-encryption-provider-cipher` | 3 – proteger datos almacenados | etcd cifrado **AES-GCM** (`APIServer.spec.encryption.type`) | Leído el Secret directamente de etcd: empieza por `k8s:enc:aesgcm:v1:` |
| `audit-profile-set` | 10 – registrar todo acceso | Perfil de auditoría `WriteRequestBodies` (registra también el contenido de cada cambio) | `oc get apiserver cluster` |
| `oauth-or-oauthclient-inactivity-timeout` | 8.2.8 – inactividad de sesión | Sesión caduca tras **15 min** sin actividad | `oc get oauth cluster` |

Efecto: los servidores de la API se reiniciaron (~8 min, la API no respondía a ratos);
los servicios del banco siguieron funcionando. Desde ahora `oc login` caduca tras 15 min
de inactividad.

Reproducirlo en otro clúster (sitio DR), tras el primer escaneo — se aplican las MISMAS
remediaciones que el operator generó (no cambios a mano):

```powershell
foreach ($n in "api-server-encryption-provider-cipher-1","audit-profile-set","oauth-or-oauthclient-inactivity-timeout") {
  oc patch complianceremediation "ocp4-pci-dss-4-0-$n" -n openshift-compliance --type merge -p '{"spec":{"apply":true}}'
}
```

## Pendiente, con su plan (13)

| Control | Sev. | Por qué falla | Plan |
|---|---|---|---|
| `configure-network-policies-namespaces` | alta | Proyectos de prácticas antiguos sin NetworkPolicy (`hola-github`, `mi-primer-app`, `mongo-demo`) | Borrarlos o aislarlos (decisión del dueño). `external-secrets-operator` ya corregido |
| `directory-access-var-log-{kube,oauth,ocp}-audit` (3) | media | Permisos de los directorios de auditoría en el nodo | Remediación automática disponible, pero es un **MachineConfig: reinicia el nodo** (en CRC = todo el clúster, y Vault queda sellado). Aplicar en una ventana de mantenimiento |
| `ocp-allowed-registries`, `-for-import` (2) | media | Se puede descargar imágenes de cualquier registro | Lista de registros permitidos (`image.config`). También reinicia/drena el nodo → ventana de mantenimiento |
| `audit-log-forwarding-enabled` | media | La auditoría no sale del clúster (un atacante podría borrarla) | OpenShift Logging + reenvío a un SIEM (fase de observabilidad) |
| `file-integrity-exists`, `-notification-enabled` (2) | media | No hay detección de cambios en ficheros del nodo | File Integrity Operator (AIDE) |
| `acs-sensor-exists`, `container-security-operator-exists`, `security-profiles-operator-exists` (3) | media | Sin seguridad en tiempo de ejecución ni escaneo continuo de imágenes | RHACS (fase 13, necesita más memoria que CRC) |
| `ocp-idp-no-htpasswd` | media | Las personas entran con htpasswd (usuarios locales) | Identidad corporativa: OpenShift OAuth contra **Keycloak** (OIDC) + MFA |

## Riesgo aceptado o falso positivo, justificado (4)

| Control | Sev. | Justificación |
|---|---|---|
| `machine-volume-encrypted` | alta | **Limitación de CRC**: el cifrado de disco del nodo se decide al INSTALAR el clúster. En el lab de 2 sitios (fase 11) se instalará con cifrado de disco (LUKS/TPM). No aceptable en producción. |
| `openshift-api-server-audit-log-path` | alta | **Falso positivo verificado a mano**: la comprobación manual que da la propia regla devuelve una ruta válida (`/var/log/openshift-apiserver/audit.log`). La regla no reconoce el formato de lista de OpenShift. |
| `scc-limit-container-allowed-capabilities` | media | **Requisito de producto**: `k10-scc` (Kasten necesita `CHOWN`, `FOWNER`, `DAC_OVERRIDE` para restaurar ficheros con sus permisos) y `pipelines-scc` (Tekton, `SETFCAP`). Revisar en cada actualización de esos productos. |
| `ingress-controller-certificate` | media | Certificado autofirmado de CRC. En producción: certificado de una CA corporativa / pública. |

> Lección: una herramienta de cumplimiento también se equivoca. Ante un FAIL hay que
> entender QUÉ comprueba la regla antes de "arreglarlo" a ciegas — o de ignorarlo.

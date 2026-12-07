# Cumplimiento PCI-DSS 4.0 con el Compliance Operator (fases 10 y 12)

El auditor de un banco no pide "cero fallos": pide que **cada control tenga un estado
conocido**: cumplido, remediado, planificado o riesgo aceptado y justificado. Esta
carpeta es esa evidencia.

| Archivo | Qué es |
|---|---|
| `00-operator-compliance.yaml` | Compliance Operator (Red Hat), canal `stable` |
| `10-escaneo-pci-dss.yaml` | Escaneo semanal (domingo 04:00 UTC): perfil **adaptado** `nubebank-pci-dss-4-0` (plataforma) y `ocp4-pci-dss-node-4-0` (nodo). **Sin remediaciones automáticas**: todo cambio se revisa |
| `15-apiserver.yaml` | Cifrado de etcd (AES-GCM) y auditoría `WriteRequestBodies`, declarados en Git |
| `20-networkpolicy-hostpath-provisioner.yaml` | NetworkPolicy del provisionador de discos de CRC |
| `30-operadores-seguridad.yaml` | File Integrity, Security Profiles, Container Security (Quay), cert-manager |
| `31-file-integrity.yaml` | AIDE en el nodo cada 15 min |
| `40-perfil-nubebank.yaml` | **TailoredProfile**: el perfil oficial + las excepciones del banco, cada una con su motivo |
| `50-registros-permitidos.yaml` | Registros de imágenes permitidos (y desde dónde se puede importar) |
| `60-certificado-ingress.yaml` | CA del banco (cert-manager) que firma `*.apps-<dominio>` |
| `61-networkpolicy-cert-manager.yaml` | NetworkPolicy de los proyectos de cert-manager |
| `70-rhacs.yaml` | Red Hat Advanced Cluster Security: operador y proyecto `stackrox` |
| `71-rhacs-central.yaml` | Central + SecuredCluster dimensionados para el lab (`instalar.sh rhacs` emite además el registro del clúster) |
| `../iam/60-oauth-keycloak.yaml` | Login de OpenShift con Keycloak (realm `operaciones`, MFA) |
| `../observabilidad/70-*`, `71-*` | Auditoría del API server reenviada a Loki |

```powershell
# ver resultados
oc get compliancescan -n openshift-compliance
oc get compliancecheckresults -n openshift-compliance -l compliance.openshift.io/check-status=FAIL
# volver a escanear a mano
oc annotate compliancescan nubebank-pci-dss-4-0 -n openshift-compliance compliance.openshift.io/rescan= --overwrite
oc annotate compliancescan ocp4-pci-dss-node-4-0-master -n openshift-compliance compliance.openshift.io/rescan= --overwrite
```

## Resultados

| | PASS | FAIL (alta / media) | MANUAL | Resultado |
|---|---|---|---|---|
| 2026-12-02, primer escaneo | 180 | 20 (3 / 17) | 22 | NON-COMPLIANT |
| 2026-12-02, tras remediar y NetworkPolicies | 184 | 16 (2 / 14) | 22 | NON-COMPLIANT |
| **2026-12-04, fase 12** | **198** (90 plataforma + 108 nodo) | **0** | 22 | **COMPLIANT** |

## Qué se hizo con cada control (2026-12-04)

| Control | Sev. | Decisión | Cómo / evidencia |
|---|---|---|---|
| `file-integrity-exists`, `-notification-enabled` | media | **Arreglado** | File Integrity Operator + `FileIntegrity nubebank-nodos`; PrometheusRule `file-integrity` |
| `security-profiles-operator-exists` | media | **Arreglado** | Security Profiles Operator |
| `container-security-operator-exists` | media | **Arreglado** | Container Security Operator (vulnerabilidades de imágenes de Quay en la consola) |
| `ocp-allowed-registries`, `-for-import` | media | **Arreglado** | Inventario de TODO el clúster; terceros limitados al repositorio exacto. Sin reinicio (bootID igual). Prueba: `docker.io/library/busybox` → *rejected by policy* |
| `ingress-controller-certificate` | media | **Arreglado** | CA del banco (cert-manager). `openssl s_client -CAfile nubebank-ca.crt` → *Verify return code: 0* en consola, OAuth y banco |
| `ocp-idp-no-htpasswd` | media | **Arreglado** | OpenShift OAuth → Keycloak (realm `operaciones`, MFA TOTP). htpasswd eliminado |
| `scc-limit-container-allowed-capabilities` | media | **Ajuste nombrado** | Variable del perfil + `^k10-scc$` (Kasten restaura dueños y permisos). Cualquier otra SCC sigue fallando |
| `directory-access-var-log-{kube,oauth,ocp}-audit` (3) | media | **Arreglado** | Remediaciones del operador (MachineConfig: reglas de auditd). Un solo reinicio, en ventana |
| `audit-log-forwarding-enabled` | media | **Arreglado** | OpenShift Logging + LokiStack (bucket propio en el almacén S3) |
| `acs-sensor-exists` | media | **Arreglado** | RHACS (Central + SecuredCluster en el mismo clúster) |
| `machine-volume-encrypted` | alta | **Excepción (a)** | Imposible en CRC: el cifrado de disco se decide al instalar. Lab de 2 sitios: LUKS/TPM. **No aceptable en producción** |
| `openshift-api-server-audit-log-path` | alta | **Excepción (b)** | Falso positivo verificado a mano (2026-12-02 y 2026-12-04): la ruta existe y el fichero rota; la regla no reconoce el formato de lista |
| `configure-network-policies-namespaces` | alta | **Arreglado** (regresión) | Al instalar cert-manager aparecieron 2 proyectos sin NetworkPolicy → `61-networkpolicy-cert-manager.yaml`. Lección: cada operador nuevo trae proyectos nuevos |

Las excepciones viven en `40-perfil-nubebank.yaml`, con el motivo **dentro** del recurso
(`rationale`), que es lo que ve el auditor. Regla de la casa: solo entra ahí (a) lo
imposible en este entorno con fecha/fase para cumplirlo, (b) un falso positivo verificado,
o (c) un ajuste de umbral que **nombra** cada excepción. Todo lo demás se arregla.

## Lecciones de la fase 12

1. **"Sin reinicio" no es "sin impacto".** Añadir la CA del banco a la confianza del
   clúster (`proxy/cluster trustedCA`) no reinicia el nodo, pero sí, en cadena, el API
   server, OAuth, la consola, la monitorización… En un nodo: ~15 min con la API
   intermitente y las rutas con 503 unos minutos. Es un cambio de **ventana de mantenimiento**.
2. **El orden importa con certificados**: primero que el clúster confíe en la CA nueva,
   después servir con ella. Al revés, la consola deja de confiar en el OAuth.
3. **Los registros permitidos tocan al `openshift-apiserver`** (`allowedRegistriesForImport`):
   se vuelve a desplegar y durante ~2 min no existe la API de rutas.
4. **Cada operador instalado es superficie nueva**: cert-manager trajo dos proyectos sin
   NetworkPolicy y el escaneo lo detectó como fallo **alto**. Por eso el escaneo es continuo.
5. **Remediaciones como código**: las que aplicó el operador (cifrado, auditoría) quedan
   ahora declaradas en Git, porque los objetos `ComplianceRemediation` cambian de nombre
   al cambiar de perfil (y no tienen finalizers: borrarlos no deshace nada, pero tampoco
   los reproduce en el sitio de DR).

6. **Una ventana = dos arranques, y cada uno deja huella.** El MachineConfig reinició el
   nodo desde dentro; ampliar la memoria de CRC exigió apagar la VM. Después de los dos:
   `instalar.sh abrir` (Vault sellado, 16 pods fuera del mesh), desfragmentar etcd (455 MB
   → 182 MB) y **revisar AIDE**: detectó los logs que el MachineConfig daemon guarda al
   reiniciar. Revisado el cambio y siendo el esperado, se reinicia la línea base
   (`oc annotate fileintegrity nubebank-nodos -n openshift-file-integrity file-integrity.openshift.io/re-init=`).
   **Nunca** reiniciar la línea base sin haber mirado qué cambió.
7. **La CA del banco también afecta a las herramientas.** `crc start` inicia sesión por la
   ruta de OAuth, que ahora firma la CA del banco: falla con *certificate signed by unknown
   authority* y deja `~/.kube/config` **vacío**. Mientras tanto, el certificado de admin de CRC:
   `$env:KUBECONFIG = "$HOME\.crc\machines\crc\kubeconfig"`.
8. **Los valores por defecto de los operadores son de producción.** El Sensor de RHACS pide
   2 CPU / 4 Gi: en un nodo al 92 % de CPU reservada se quedó *Pending*. Loki `1x.demo`
   admite 4 MB/s y la auditoría con cuerpos de petición llega a ráfagas: respondía *429*.
   Dimensionar es parte de instalar.
9. **El estado agregado puede quedarse viejo.** Al cambiar al perfil adaptado, la
   `ComplianceSuite` siguió listando el escaneo antiguo como NON-COMPLIANT (y con él la
   alerta). Borrar la suite es seguro: el `ScanSettingBinding` la recrea con los escaneos actuales.
10. **Probar el flujo completo, no solo el primer salto.** El cliente `openshift` del realm
    `operaciones` se creó con PKCE obligatorio "por si acaso". La comprobación se quedó en
    "la consola redirige a Keycloak"; el primer login real falló con *Missing parameter:
    code_challenge_method*: el servidor OAuth de OpenShift es un cliente **confidencial**
    (secreto) y no envía PKCE. PKCE es para clientes **públicos** (la web del banco sí lo usa,
    `realm-nubebank.json`). Corregido en Git y en el Keycloak vivo (`kcadm.sh` dentro del pod:
    `--import-realm` no reimporta un realm que ya existe).
11. **Una puerta por tipo de usuario.** El login del personal (realm `operaciones`) estaba
    publicado en el dominio de los CLIENTES (`api-nubebank-dev…/auth`): la consola de
    OpenShift "llevaba a la web del banco". Ahora tiene nombre propio, `sso.<dominio>`, con
    dos Routes que solo exponen `/auth/realms/operaciones` y `/auth/resources` (ni admin,
    ni el realm de clientes, ni `master`: 503), y el gateway del banco ya no sirve ese
    realm. El realm de clientes no cambia (mismo emisor: los servicios no se tocan).
    El emisor del realm lo fija su atributo `frontendUrl`. Trampa de CRC en Windows: no
    hay DNS comodín; CRC añade al fichero `hosts` las Routes con `spec.host`, no las que
    usan `subdomain` (portables): hay que añadir `127.0.0.1 sso.apps-crc.testing` a mano.
    En CRC sobre Linux (libvirt, p. ej. Ubuntu sin DNS de NetworkManager) pasa lo mismo,
    pero la IP es la de la VM, no 127.0.0.1: `echo "$(crc ip) sso.apps-crc.testing" | sudo tee -a /etc/hosts`.

## Confiar en la CA del banco desde Windows (quitar el "No es seguro")

El certificado público de la CA está en `nubebank-ca.crt` (junto al repo, fuera de él).
Importarlo en el almacén de **Entidades de certificación raíz de confianza** del usuario:

```powershell
Import-Certificate -FilePath ..\nubebank-ca.crt -CertStoreLocation Cert:\CurrentUser\Root
```

Es una CA de laboratorio: confiar en ella solo en este equipo.

## Pendiente

- **Cifrado de disco** del nodo: al instalar el lab de 2 sitios.
- **Almacén S3 en otro sitio** con un usuario por bucket (hoy Loki y Kasten usan el raíz).
- **Scanner V4 de RHACS** cuando haya memoria (hoy desactivado).
- ~~**Construir fuera de `nubebank-dev`**~~ **Hecho (2026-12-04):** proyecto `nubebank-ci`;
  `nubebank-dev` solo recibe imágenes firmadas (ver `plataforma/cicd/FIRMA-DE-IMAGENES.md`).
- **AIDE**: excluir `/etc/machine-config-daemon/previous-logs` (cambia en cada reinicio).
- **SecretStore para `openshift-config`**: el secreto del cliente OIDC se copia desde Vault
  con `instalar.sh oauth` (el operador de Vault no puede crear políticas nuevas sin el raíz).
- Eliminar `kubeadmin` en producción tras comprobar el login corporativo.

> Lección de la fase 10 que sigue vigente: una herramienta de cumplimiento también se
> equivoca. Ante un FAIL hay que entender QUÉ comprueba la regla antes de "arreglarlo" a
> ciegas, o de ignorarlo.

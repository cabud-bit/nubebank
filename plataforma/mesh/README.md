# Fase 10 (5) — Service Mesh en modo *ambient*

**Objetivo:** que cada servicio tenga una **identidad criptográfica** (no solo una IP) y que
todo el tráfico entre pods viaje **cifrado con mTLS**, sin tocar el código de las apps.

| Ya teníamos | Responde a | Añade el mesh |
|---|---|---|
| NetworkPolicies | ¿qué **IP/pod** puede conectar? (L3/L4) | — |
| JWT de Keycloak | ¿qué **usuario** pide esto? | — |
| **Service Mesh** | ¿qué **servicio** me llama? ¿va cifrado? | Identidad SPIFFE por ServiceAccount + mTLS |

Identidad de cada pod: `spiffe://cluster.local/ns/<namespace>/sa/<serviceaccount>`.
En banca, cifrar también el tráfico **interno** lo pide PCI-DSS 4.0 (req. 4) y el modelo Zero Trust.

## ¿Por qué *ambient* y no sidecars?

| | Sidecar | Ambient |
|---|---|---|
| Proxy | un Envoy dentro de **cada** pod | **ztunnel**: uno por nodo (L4 + mTLS) |
| Capa 7 (rutas, reintentos) | siempre, en cada pod | solo donde se ponga un **waypoint** |
| Enrolar un servicio | reiniciar pods | etiqueta en el namespace, sin reinicio |
| Coste medido en CRC | ~50–100 MB × pod | istiod 112 Mi + ztunnel 3 Mi + CNI 37 Mi |

## Piezas

| Archivo | Qué es | Quién lo aplica |
|---|---|---|
| `00-operator-service-mesh.yaml` | Operator OSSM 3 (canal fijo `stable-3.5`, Istio v1.31.4) | A mano, admin |
| `05-permisos-argocd.yaml` | ClusterRole mínimo para que Argo gestione `istios/istiocnis/ztunnels` (son de ámbito clúster) | A mano, admin |
| `10-mesh-app.yaml` | Application `nubebank-mesh` de Argo CD | A mano |
| `plano-de-control/` | Namespaces + `IstioCNI` (istio-cni) + `Istio` (istiod, istio-system) + `ZTunnel` (ztunnel) | **Argo CD** |

## Requisito de red: OVN-Kubernetes en *local gateway*

Obligatorio en OpenShift para ambient (doc. OSSM 3.x). Sin él, las sondas
del kubelet a los pods enrolados no pasan por la pila de red del nodo, se saltan la
redirección de ambient y **fallan** (reinicios en bucle).

```powershell
oc patch network.operator.openshift.io cluster --type=merge -p '{"spec":{"defaultNetwork":{"ovnKubernetesConfig":{"gatewayConfig":{"routingViaHost":true}}}}}'
```

Efecto observado (2026-12-03): se reinician `ovnkube-node` y `ovnkube-control-plane`, ~1 min
sin red; después el gateway del banco respondió 200 y ningún operator quedó degradado.
Reversible con `false`. Es configuración del clúster: **repetir en cada clúster (sitio DR incluido)**.

## Instalación desde cero (clúster nuevo o sitio DR)

```powershell
oc apply -f plataforma/mesh/00-operator-service-mesh.yaml        # esperar CSV Succeeded
oc patch network.operator.openshift.io cluster --type=merge -p '{"spec":{"defaultNetwork":{"ovnKubernetesConfig":{"gatewayConfig":{"routingViaHost":true}}}}}'
oc apply -f plataforma/mesh/05-permisos-argocd.yaml
oc apply -f plataforma/mesh/10-mesh-app.yaml
oc get istio,istiocni,ztunnel                                    # los tres Healthy
```

## Estado

- [x] Operator, red, plano de control (istiod, istio-cni, ztunnel) `Healthy` — 2026-12-03
- [ ] NetworkPolicies: permitir HBONE (15008) y las sondas; NP en istio-system/istio-cni/ztunnel (regla de cumplimiento)
- [ ] Enrolar `nubebank-dev` (`istio.io/dataplane-mode=ambient`) y comprobar cifrado
- [ ] mTLS STRICT + AuthorizationPolicy por identidad (decidir caso Kasten → BDs)
- [ ] Waypoint en `cuentas` (L7)
- [ ] Kiali

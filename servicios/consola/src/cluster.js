// =====================================================================
//  Acceso de SOLO LECTURA al clúster: API de Kubernetes y Prometheus (Thanos)
// =====================================================================
// La consola se identifica con el token de su ServiceAccount (consola, en
// nubebank-operacion). Lo que puede leer lo decide el RBAC, no este código:
// ClusterRole nubebank-consola-lectura (plataforma/operacion/10-consola-rbac.yaml),
// concedido SOLO en los proyectos del banco. Sin secrets, sin exec, sin escribir.
//
// Prometheus: Thanos Querier por el puerto "tenancy" (9092). Exige el parámetro
// namespace= y comprueba que el token pueda "get pods.metrics.k8s.io" ahí: la
// consola solo ve las métricas de los proyectos que ya puede ver.
//
// Certificados: la CA del API server y la del service-ca (Thanos) vienen en el
// volumen de la ServiceAccount; la del router (URL pública), en el ConfigMap
// ca-confianza. package.json los junta en NODE_EXTRA_CA_CERTS.

const fs = require("node:fs");

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const K8S = process.env.K8S_URL || "https://kubernetes.default.svc";
const THANOS = process.env.THANOS_URL || "https://thanos-querier.openshift-monitoring.svc:9092";
const THANOS_REGLAS = process.env.THANOS_REGLAS_URL || "https://thanos-querier.openshift-monitoring.svc:9093";

// El kubelet renueva el token proyectado (dura ~1 h): se relee cada minuto.
let cacheToken = { valor: null, leido: 0 };
function token() {
  if (!cacheToken.valor || Date.now() - cacheToken.leido > 60000) {
    cacheToken = { valor: fs.readFileSync(`${SA}/token`, "utf8").trim(), leido: Date.now() };
  }
  return cacheToken.valor;
}

class ErrorCluster extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

async function pedir(url, { texto = false, timeout = 6000 } = {}) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) {
    const cuerpo = (await r.text()).slice(0, 200);
    throw new ErrorCluster(`HTTP ${r.status} en ${new URL(url).pathname}: ${cuerpo}`, r.status);
  }
  return texto ? r.text() : r.json();
}

// ---------- Kubernetes ----------
const k8s = (ruta, opciones) => pedir(K8S + ruta, opciones);
const lista = async (ruta) => (await k8s(ruta)).items || [];

const pods = (ns, selector) => lista(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(selector)}`);
const workload = (ns, kind, nombre) => k8s(`/apis/apps/v1/namespaces/${ns}/${kind}/${nombre}`);
const eventos = (ns) => lista(`/api/v1/namespaces/${ns}/events?limit=500`);
function logs(ns, pod, { contenedor, lineas = 100, desdeSegundos } = {}) {
  const q = new URLSearchParams({ tailLines: String(lineas), timestamps: "false" });
  if (contenedor) q.set("container", contenedor);
  if (desdeSegundos) q.set("sinceSeconds", String(desdeSegundos));
  return k8s(`/api/v1/namespaces/${ns}/pods/${pod}/log?${q}`, { texto: true, timeout: 10000 });
}

// ---------- Prometheus (Thanos Querier, modo tenancy) ----------
async function promql(ns, consulta) {
  const q = new URLSearchParams({ namespace: ns, query: consulta });
  const d = await pedir(`${THANOS}/api/v1/query?${q}`);
  return d.data?.result || [];
}
// Escalar por etiqueta: { clientes: 1.2, cuentas: 0.4, ... }
async function porEtiqueta(ns, consulta, etiqueta) {
  const out = {};
  for (const s of await promql(ns, consulta)) out[s.metric[etiqueta] ?? ""] = Number(s.value[1]);
  return out;
}
// Reglas de alerta del proyecto con su estado (inactive / pending / firing).
async function reglas(ns) {
  const q = new URLSearchParams({ namespace: ns, type: "alert" });
  const d = await pedir(`${THANOS_REGLAS}/api/v1/rules?${q}`);
  return (d.data?.groups || []).flatMap((g) => g.rules || []);
}

module.exports = { k8s, lista, pods, workload, eventos, logs, promql, porEtiqueta, reglas, ErrorCluster };

// =====================================================================
//  ESTADO del banco: qué piezas hay, cómo están y qué dicen las métricas
// =====================================================================
// El catálogo es la "foto" de la arquitectura que vigila la consola. Pieza
// nueva en el banco -> añadirla aquí (y su proyecto al RBAC de la consola).

const c = require("./cluster");

const DEV = "nubebank-dev";
const CATALOGO = [
  { id: "gateway",        nombre: "Gateway (nginx)",     grupo: "Entrada",    ns: DEV, kind: "deployments" },
  { id: "clientes",       nombre: "Clientes",            grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "cuentas",        nombre: "Cuentas",             grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "transferencias", nombre: "Transferencias",      grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "auditoria",      nombre: "Auditoría",           grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "notificaciones", nombre: "Notificaciones",      grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "asistente",      nombre: "Asistente (IA)",      grupo: "Servicios",  ns: DEV, kind: "deployments", metricas: true },
  { id: "mongodb-clientes",          nombre: "MongoDB clientes",          grupo: "Datos", ns: DEV, kind: "deployments" },
  { id: "postgresql-cuentas",        nombre: "PostgreSQL cuentas",        grupo: "Datos", ns: DEV, kind: "statefulsets" },
  { id: "postgresql-transferencias", nombre: "PostgreSQL transferencias", grupo: "Datos", ns: DEV, kind: "statefulsets" },
  { id: "postgresql-auditoria",      nombre: "PostgreSQL auditoría",      grupo: "Datos", ns: DEV, kind: "statefulsets" },
  { id: "keycloak", nombre: "Keycloak (identidad)", grupo: "Plataforma", ns: "nubebank-iam",   kind: "deployments" },
  { id: "kafka",    nombre: "Kafka (eventos)",      grupo: "Plataforma", ns: "nubebank-eventos", kind: "pods",
    selector: "strimzi.io/cluster=nubebank,strimzi.io/broker-role=true" },
  { id: "vault",    nombre: "Vault (secretos)",     grupo: "Plataforma", ns: "nubebank-vault", kind: "statefulsets",
    nota: "Listo = abierto (sellado no pasa la sonda de lectura)" },
];
const porId = Object.fromEntries(CATALOGO.map((x) => [x.id, x]));

const UNA_HORA = 3600 * 1000;

// Resumen de un pod: lo que un operador mira primero.
function resumenPod(p) {
  const cs = p.status?.containerStatuses || [];
  const reinicios = cs.reduce((s, x) => s + (x.restartCount || 0), 0);
  // Último reinicio: cuándo terminó la ejecución anterior y por qué (OOMKilled, Error...).
  const anteriores = cs.map((x) => x.lastState?.terminated).filter(Boolean);
  const ultimo = anteriores.sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt))[0];
  const esperando = cs.map((x) => x.state?.waiting?.reason).find(Boolean);   // CrashLoopBackOff, ImagePullBackOff...
  return {
    nombre: p.metadata.name,
    fase: p.status?.phase,
    listo: cs.length > 0 && cs.every((x) => x.ready),
    reinicios,
    ultimoReinicio: ultimo ? { motivo: ultimo.reason, codigo: ultimo.exitCode, fecha: ultimo.finishedAt } : null,
    esperando: esperando || null,
    creado: p.metadata.creationTimestamp,
    contenedor: p.spec?.containers?.[0]?.name,
  };
}

async function podsDe(comp) {
  if (comp.kind === "pods") return c.pods(comp.ns, comp.selector);
  const w = await c.workload(comp.ns, comp.kind, comp.id);
  const sel = Object.entries(w.spec.selector.matchLabels || {}).map(([k, v]) => `${k}=${v}`).join(",");
  return c.pods(comp.ns, sel);
}

async function estadoComponente(comp) {
  try {
    let deseadas, listas;
    if (comp.kind === "pods") {
      const ps = await c.pods(comp.ns, comp.selector);
      deseadas = ps.length; listas = ps.filter((p) => resumenPod(p).listo).length;
      return conclusion(comp, deseadas, listas, ps.map(resumenPod));
    }
    const w = await c.workload(comp.ns, comp.kind, comp.id);
    deseadas = w.spec.replicas ?? 1; listas = w.status.readyReplicas || 0;
    const ps = await podsDe(comp);
    return conclusion(comp, deseadas, listas, ps.map(resumenPod));
  } catch (err) {
    return { ...publico(comp), estado: "desconocido", detalle: err.status === 404 ? "No existe en el clúster" : err.message, pods: [] };
  }
}

function conclusion(comp, deseadas, listas, pods) {
  const reinicioReciente = pods.some((p) => p.ultimoReinicio && Date.now() - new Date(p.ultimoReinicio.fecha) < UNA_HORA);
  let estado = "ok", detalle = `${listas}/${deseadas} listas`;
  if (deseadas > 0 && listas === 0) estado = "caido";
  else if (listas < deseadas) estado = "degradado";
  else if (reinicioReciente) { estado = "degradado"; detalle += " · reinició en la última hora"; }
  const esperando = pods.find((p) => p.esperando);
  if (esperando) detalle += ` · ${esperando.esperando}`;
  return { ...publico(comp), estado, detalle, deseadas, listas, pods };
}

const publico = (comp) => ({ id: comp.id, nombre: comp.nombre, grupo: comp.grupo, ns: comp.ns, nota: comp.nota });

// Patrón RED por servicio (últimos 5 min): peticiones/s, % de errores 5xx, latencia p95.
async function metricasServicios() {
  const base = 'http_server_duracion_segundos';
  const [rps, err, p95] = await Promise.all([
    c.porEtiqueta(DEV, `sum by (servicio) (rate(${base}_count[5m]))`, "servicio"),
    c.porEtiqueta(DEV, `sum by (servicio) (rate(${base}_count{estado=~"5.."}[5m]))`, "servicio"),
    c.porEtiqueta(DEV, `histogram_quantile(0.95, sum by (le, servicio) (rate(${base}_bucket[5m])))`, "servicio"),
  ]);
  const out = {};
  for (const s of Object.keys(rps)) {
    out[s] = {
      rps: rps[s],
      errores: rps[s] > 0 ? (err[s] || 0) / rps[s] : 0,
      p95ms: Number.isFinite(p95[s]) ? p95[s] * 1000 : null,
    };
  }
  return out;
}

// Mensajes de Kafka pendientes de consumir, por grupo de consumidores.
const retrasoKafka = () =>
  c.porEtiqueta("nubebank-eventos", "sum by (consumergroup) (kafka_consumergroup_lag)", "consumergroup");

// Argo CD: ¿está aplicado en el clúster lo que dice Git?
async function gitops() {
  const apps = await c.lista("/apis/argoproj.io/v1alpha1/namespaces/openshift-gitops/applications");
  return apps.map((a) => ({
    nombre: a.metadata.name,
    sync: a.status?.sync?.status || "Unknown",
    salud: a.status?.health?.status || "Unknown",
    // Qué recursos concretos no están sanos (lo primero que hay que mirar).
    problemas: (a.status?.resources || [])
      .filter((r) => (r.health && r.health.status !== "Healthy") || r.status === "OutOfSync")
      .slice(0, 8)
      .map((r) => ({ tipo: r.kind, nombre: r.name, ns: r.namespace, salud: r.health?.status, sync: r.status, mensaje: r.health?.message })),
  }));
}

// Reglas de alerta de los proyectos del banco (todas, con su estado).
async function alertas() {
  const out = [];
  for (const ns of [DEV, "nubebank-eventos", "nubebank-operacion"]) {
    try {
      for (const r of await c.reglas(ns)) {
        out.push({
          nombre: r.name, ns, estado: r.state, severidad: r.labels?.severity || "—",
          resumen: r.annotations?.summary || r.annotations?.description || "",
          descripcion: r.annotations?.description || "",
          activas: (r.alerts || []).map((a) => ({ estado: a.state, desde: a.activeAt, etiquetas: a.labels })),
        });
      }
    } catch { /* proyecto sin reglas o sin permiso: no rompe el resto */ }
  }
  const orden = { firing: 0, pending: 1, inactive: 2 };
  return out.sort((a, b) => (orden[a.estado] ?? 3) - (orden[b.estado] ?? 3));
}

// Foto completa (con caché corta: varias pestañas abiertas no multiplican las consultas).
let cache = { en: 0, valor: null };
async function foto() {
  if (cache.valor && Date.now() - cache.en < 5000) return cache.valor;
  const [componentes, metricas, kafka, argo, reglas] = await Promise.all([
    Promise.all(CATALOGO.map(estadoComponente)),
    metricasServicios().catch((e) => ({ _error: e.message })),
    retrasoKafka().catch((e) => ({ _error: e.message })),
    gitops().catch((e) => [{ nombre: "(no se pudo leer Argo CD)", sync: "Unknown", salud: "Unknown", problemas: [], error: e.message }]),
    alertas(),
  ]);
  for (const comp of componentes) if (metricas[comp.id]) comp.metricas = metricas[comp.id];
  const valor = {
    generado: new Date().toISOString(),
    componentes,
    kafka,
    gitops: argo,
    alertas: reglas,
    resumen: {
      ok: componentes.filter((x) => x.estado === "ok").length,
      degradados: componentes.filter((x) => x.estado === "degradado").length,
      caidos: componentes.filter((x) => ["caido", "desconocido"].includes(x.estado)).length,
      alertasActivas: reglas.filter((r) => r.estado === "firing").length,
    },
  };
  cache = { en: Date.now(), valor };
  return valor;
}

module.exports = { CATALOGO, porId, foto, estadoComponente, podsDe, resumenPod, metricasServicios, gitops, alertas, retrasoKafka };

// =====================================================================
//  DIAGNÓSTICO: pods, eventos y logs de una pieza; rastreo por X-Request-Id
// =====================================================================
// Los logs pasan por censurar() antes de salir de la consola: aunque los
// servicios no deberían escribir secretos, un log es el sitio clásico por
// donde se escapan (un token en una cabecera, una contraseña en un error).

const c = require("./cluster");
const { CATALOGO, porId, podsDe, resumenPod } = require("./estado");

const CENSURAS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***"],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[JWT]"],
  [/("?(?:password|passwd|contrase(?:ñ|n)a|secret|client_secret|clave|token)"?\s*[:=]\s*"?)[^"\s,}&]+/gi, "$1***"],
];
const censurar = (linea) => CENSURAS.reduce((s, [rx, rep]) => s.replace(rx, rep), linea);

// Una línea de log: si es JSON (los servicios del banco) se extraen los campos.
function interpretar(linea) {
  const limpia = censurar(linea);
  try {
    const j = JSON.parse(limpia);
    if (j && typeof j === "object") {
      return { ts: j.ts || j.time || null, nivel: j.nivel || j.level || (j.estado >= 500 ? "error" : "info"), msg: j.msg || `${j.metodo || ""} ${j.ruta || ""} ${j.estado || ""}`.trim(), json: j, texto: limpia };
    }
  } catch { /* no es JSON: texto plano (PostgreSQL, Keycloak, Kafka...) */ }
  const nivel = /\b(ERROR|FATAL|SEVERE|PANIC)\b/i.test(limpia) ? "error" : /\bWARN(ING)?\b/i.test(limpia) ? "warn" : "info";
  return { ts: null, nivel, msg: limpia, texto: limpia };
}

async function diagnostico(id, { lineas = 100, nivel = "todos" } = {}) {
  const comp = porId[id];
  if (!comp) return null;
  const ps = await podsDe(comp);
  const nombres = new Set(ps.map((p) => p.metadata.name));
  // Eventos de Kubernetes de esos pods (y de su Deployment/ReplicaSet/StatefulSet).
  const evs = (await c.eventos(comp.ns).catch(() => []))
    .filter((e) => nombres.has(e.involvedObject?.name) || (e.involvedObject?.name || "").startsWith(comp.id))
    .map((e) => ({
      tipo: e.type, motivo: e.reason, objeto: `${e.involvedObject.kind}/${e.involvedObject.name}`,
      mensaje: e.message, veces: e.count || e.series?.count || 1,
      ultima: e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp,
    }))
    .sort((a, b) => new Date(b.ultima) - new Date(a.ultima))
    .slice(0, 30);
  const pods = await Promise.all(ps.map(async (p) => {
    const r = resumenPod(p);
    let lineasLog = [];
    try {
      const texto = await c.logs(comp.ns, r.nombre, { contenedor: r.contenedor, lineas: Math.min(Number(lineas) || 100, 500) });
      lineasLog = texto.split("\n").filter(Boolean).map(interpretar);
      if (nivel === "problemas") lineasLog = lineasLog.filter((l) => l.nivel === "error" || l.nivel === "warn");
    } catch (err) { lineasLog = [{ nivel: "error", msg: `No se pudieron leer los logs: ${err.message}` }]; }
    // Logs de la ejecución ANTERIOR si el pod se reinició: ahí suele estar la causa.
    let anterior = null;
    if (r.reinicios > 0) {
      try {
        const q = new URLSearchParams({ previous: "true", tailLines: "40", container: r.contenedor });
        anterior = (await c.k8s(`/api/v1/namespaces/${comp.ns}/pods/${r.nombre}/log?${q}`, { texto: true }))
          .split("\n").filter(Boolean).map(interpretar);
      } catch { anterior = null; }
    }
    return { ...r, logs: lineasLog, logsAnteriores: anterior };
  }));
  return { componente: { id: comp.id, nombre: comp.nombre, ns: comp.ns }, eventos: evs, pods };
}

// ---------- Rastrear una petición ----------
// El gateway pone un X-Request-Id a cada petición y todos los servicios lo
// escriben en sus logs JSON: buscarlo en todos reconstruye el recorrido
// (gateway -> transferencias -> cuentas -> clientes...).
const RASTREABLES = CATALOGO.filter((x) => x.ns === "nubebank-dev" && x.kind === "deployments" && !x.id.startsWith("mongodb"));

async function rastrear(requestId, { minutos = 60 } = {}) {
  const encontrados = [];
  const revisados = [];
  await Promise.all(RASTREABLES.map(async (comp) => {
    const ps = await podsDe(comp).catch(() => []);
    await Promise.all(ps.map(async (p) => {
      const r = resumenPod(p);
      try {
        const texto = await c.logs(comp.ns, r.nombre, { contenedor: r.contenedor, lineas: 5000, desdeSegundos: minutos * 60 });
        revisados.push(r.nombre);
        for (const l of texto.split("\n")) {
          if (l.includes(requestId)) encontrados.push({ servicio: comp.id, pod: r.nombre, ...interpretar(l) });
        }
      } catch { /* pod sin logs (recién creado) */ }
    }));
  }));
  encontrados.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return { requestId, minutos, podsRevisados: revisados.length, lineas: encontrados };
}

module.exports = { diagnostico, rastrear, censurar };

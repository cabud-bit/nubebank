// =====================================================================
//  Métricas Prometheus (común a los servicios)
// =====================================================================
// Prometheus "raspa" (scrape) GET /metrics cada 30 s y guarda series de tiempo.
// Tres familias de métricas:
//   1. Técnicas automáticas: CPU, memoria, heap, lag del event loop de Node.
//   2. HTTP (patrón RED): Rate (peticiones/s), Errors (5xx), Duration (latencia).
//   3. De NEGOCIO: transferencias completadas, eventos en la outbox... las
//      define cada servicio con crearContador / crearGauge.
//
// ⚠️ Cardinalidad: cada combinación distinta de etiquetas es una serie nueva.
// Por eso la etiqueta "ruta" usa el PATRÓN (/api/cuentas/:numero) y nunca la
// URL real (/api/cuentas/NB2321475829): con millones de cuentas, Prometheus
// moriría. Nunca uses ids, emails o montos como etiqueta.

const client = require("prom-client");

const registro = new client.Registry();
registro.setDefaultLabels({ servicio: process.env.SERVICIO || require("../package.json").name.replace(/^nubebank-/, "") });
client.collectDefaultMetrics({ register: registro });

const duracionHttp = new client.Histogram({
  name: "http_server_duracion_segundos",
  help: "Duración de las peticiones HTTP atendidas",
  labelNames: ["metodo", "ruta", "estado"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registro],
});

// Middleware: mide cada petición (salvo /metrics y las sondas de salud).
function medirHttp(req, res, next) {
  if (req.path === "/metrics" || req.path.startsWith("/salud")) return next();
  const fin = duracionHttp.startTimer();
  res.on("finish", () => {
    const ruta = req.route ? (req.baseUrl || "") + req.route.path : (res.statusCode === 404 ? "no-encontrada" : "estatico");
    fin({ metodo: req.method, ruta, estado: String(res.statusCode) });
  });
  next();
}

// GET /metrics (solo accesible dentro del clúster: el gateway no lo publica).
function exponer(app) {
  app.get("/metrics", async (req, res) => {
    res.set("Content-Type", registro.contentType);
    res.end(await registro.metrics());
  });
}

// Contador con etiquetas. "iniciales": combinaciones de etiquetas que se crean en 0
// al arrancar. LECCIÓN DE LA FASE 6: una serie que "nace" ya con valor (p. ej. 5)
// no tiene valor anterior, y increase()/rate() la cuentan como 0 -> una alerta
// basada en increase() NO se dispara con el primer incidente. Inicializar en 0
// garantiza que el primer aumento se vea.
const crearContador = (name, help, labelNames = [], iniciales = []) => {
  const c = new client.Counter({ name, help, labelNames, registers: [registro] });
  if (!labelNames.length) c.inc(0);
  for (const etiquetas of iniciales) c.inc(etiquetas, 0);
  return c;
};
const crearGauge = (name, help, collect) => new client.Gauge({ name, help, registers: [registro], collect });

module.exports = { medirHttp, exponer, crearContador, crearGauge };

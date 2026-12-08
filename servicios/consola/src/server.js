// =====================================================================
//  NubeBank (ficticio) - CONSOLA DE OPERACIÓN
// =====================================================================
// Para el administrador de la aplicación (rol admin-app del realm nubebank):
//   - Estado:      cada pieza del banco (réplicas, reinicios, métricas RED),
//                  Argo CD, Kafka y alertas de Prometheus
//   - Pruebas:     baterías sintéticas bajo demanda y automáticas
//   - Diagnóstico: pods, eventos y logs (censurados) de una pieza
//   - Rastrear:    el recorrido de una petición por su X-Request-Id
//
//   navegador ──JWT (admin-app)──► gateway ──► consola (nubebank-operacion)
//                                                │ token de SU ServiceAccount (solo lectura)
//                                                ├──► API de Kubernetes (pods, eventos, logs)
//                                                ├──► Thanos (métricas y alertas, modo tenancy)
//                                                └──► URL pública del banco (pruebas, como un cliente)
//
// Principios:
//  - SOLO LECTURA sobre el clúster: arreglar algo es un commit (Git + Argo CD).
//    Ni secrets, ni exec, ni reinicios desde aquí: lo impide el RBAC, no el código.
//  - Las pruebas usan un cliente SINTÉTICO, nunca datos de clientes reales.
//  - Cada prueba lanzada queda en el log con quién la lanzó.

const express = require("express");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const metricas = require("./metricas");
const { autenticar, exigirRol } = require("./auth");
const estado = require("./estado");
const { diagnostico, rastrear } = require("./diagnostico");
const pruebas = require("./pruebas");

const PORT = Number(process.env.PORT || 8080);
const VERSION = require("../package.json").version;
const MAX_HISTORIAL = 50;

function log(nivel, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "consola", pod: os.hostname(), msg, ...extra }));
}

// ---------- Métricas propias: el resultado de las pruebas también se vigila ----------
const BATERIAS = pruebas.catalogo().map((b) => b.id);
const ejecuciones = metricas.crearContador("nubebank_consola_pruebas_total", "Ejecuciones de baterías de prueba",
  ["bateria", "resultado", "origen"],
  BATERIAS.flatMap((bateria) => ["ok", "aviso", "fallo"].flatMap((resultado) => ["manual", "automatica"].map((origen) => ({ bateria, resultado, origen })))));
// 1 = la última ejecución no tuvo fallos. Lo usa la alerta NubeBankPruebaSinteticaFallando.
const ultimoResultado = {};
metricas.crearGauge("nubebank_consola_prueba_ok", "1 si la última ejecución de la batería no tuvo fallos", function () {
  this.reset();
  for (const [bateria, ok] of Object.entries(ultimoResultado)) this.labels(bateria).set(ok ? 1 : 0);
}, ["bateria"]);

const historial = [];   // últimas ejecuciones (en memoria: 1 réplica)

async function lanzar(id, usuario, origen) {
  const ej = await pruebas.ejecutar(id, usuario);
  if (!ej) return null;
  ej.origen = origen;
  historial.unshift(ej);
  historial.length = Math.min(historial.length, MAX_HISTORIAL);
  ejecuciones.inc({ bateria: id, resultado: ej.resultado, origen });
  ultimoResultado[id] = ej.resultado !== "fallo";
  // Auditoría: quién lanzó qué y con qué resultado (los pasos fallidos, sin datos de clientes).
  log(ej.resultado === "fallo" ? "warn" : "info", "prueba ejecutada", {
    bateria: id, origen, usuario, resultado: ej.resultado, ms: ej.ms, resumen: ej.resumen,
    fallos: ej.pasos.filter((p) => p.resultado !== "ok").map((p) => ({ paso: p.nombre, detalle: p.detalle, requestId: p.requestId })),
  });
  return ej;
}

const app = express();
app.use(metricas.medirHttp);
metricas.exponer();
app.use(express.json({ limit: "8kb" }));
app.use((req, res, next) => { req.id = req.get("X-Request-Id") || crypto.randomUUID(); next(); });
// La página no guarda datos en caché del navegador ni se deja incrustar (clickjacking).
app.use((req, res, next) => { res.set({ "X-Frame-Options": "DENY", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); next(); });

app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));
app.get("/salud/listo", (req, res) => res.json({ estado: "listo" }));

// La página (pública: sin datos). Los datos salen solo por la API, con token admin-app.
app.use(express.static(path.join(__dirname, "..", "public"), { index: "index.html" }));

const api = express.Router();
api.use(autenticar, exigirRol("admin-app"));

api.get("/info", (req, res) => res.json({
  servicio: "consola", version: VERSION, pod: os.hostname(), usuario: req.usuario.nombre,
  pruebasPreparadas: pruebas.preparado(), automaticas: PROGRAMA,
}));

api.get("/estado", async (req, res) => res.json(await estado.foto()));

api.get("/componentes/:id/diagnostico", async (req, res) => {
  const nivel = req.query.nivel === "problemas" ? "problemas" : "todos";
  const d = await diagnostico(req.params.id, { lineas: req.query.lineas, nivel });
  if (!d) return res.status(404).json({ error: "Componente desconocido" });
  log("info", "diagnóstico consultado", { requestId: req.id, usuario: req.usuario.nombre, componente: req.params.id });
  res.json(d);
});

api.get("/rastrear/:requestId", async (req, res) => {
  const id = req.params.requestId;
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return res.status(400).json({ error: "X-Request-Id con formato inválido" });
  const minutos = Math.min(Number(req.query.minutos) || 60, 360);
  log("info", "rastreo", { requestId: req.id, usuario: req.usuario.nombre, buscado: id, minutos });
  res.json(await rastrear(id, { minutos }));
});

api.get("/pruebas", (req, res) => res.json({ baterias: pruebas.catalogo(), historial: historial.map(({ pasos, ...r }) => r), automaticas: PROGRAMA }));
api.get("/pruebas/ejecuciones/:id", (req, res) => {
  const ej = historial.find((x) => x.id === req.params.id);
  return ej ? res.json(ej) : res.status(404).json({ error: "Ejecución no encontrada (se guardan las últimas 50)" });
});
api.post("/pruebas/:bateria", async (req, res) => {
  const ej = await lanzar(req.params.bateria, req.usuario.nombre, "manual");
  if (!ej) return res.status(404).json({ error: "Batería desconocida" });
  res.json(ej);
});

app.use("/api/operaciones", api);
app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, req, res, next) => {
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) log("error", "error no controlado", { requestId: req.id, error: err.message });
  res.status(status).json({ error: status >= 500 ? `Error al consultar el clúster: ${err.message}` : err.message });
});

// ---------- Pruebas automáticas (monitoreo sintético) ----------
// PRUEBAS_AUTOMATICAS="salud:5,seguridad:15,e2e:30,plataforma:10" -> batería:minutos.
// Así una avería se detecta aunque nadie esté mirando la consola: la alerta
// NubeBankPruebaSinteticaFallando salta con nubebank_consola_prueba_ok == 0.
const PROGRAMA = Object.fromEntries((process.env.PRUEBAS_AUTOMATICAS || "")
  .split(",").map((x) => x.trim().split(":")).filter(([b, m]) => pruebas.bateriaPorId[b] && Number(m) >= 1)
  .map(([b, m]) => [b, Number(m)]));
// Tras un fallo se repite pronto (REINTENTO_MIN): si no, una batería lenta (e2e cada 30 min)
// que falló en un corte breve dejaría la métrica a 0 media hora y la alerta saltaría con el
// banco ya recuperado. La alerta exige `for: 10m`, así que 2-3 reintentos fallidos = avería real.
const REINTENTO_MIN = 3;
for (const [bateria, minutos] of Object.entries(PROGRAMA)) {
  const correr = async () => {
    let fallo = true;
    try { fallo = (await lanzar(bateria, "automatico", "automatica"))?.resultado === "fallo"; }
    catch (err) { log("warn", "prueba automática con error", { bateria, error: err.message }); }
    setTimeout(correr, (fallo ? Math.min(minutos, REINTENTO_MIN) : minutos) * 60000).unref();
  };
  setTimeout(correr, 60000 + Math.random() * 30000).unref();        // primera, al minuto de arrancar
}

const server = app.listen(PORT, () => log("info", "Consola de operación escuchando", { puerto: PORT, automaticas: PROGRAMA, pruebasPreparadas: pruebas.preparado() }));
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
});

// =====================================================================
//  NubeBank (ficticio) - Microservicio de AUDITORÍA
// =====================================================================
// Consume TODOS los eventos de transferencias y los guarda para siempre en su
// propia base (registro de auditoría: quién hizo qué, cuándo, desde qué pod).
//
// Es un CONSUMIDOR de Kafka: Transferencias no sabe que existe. Si mañana se
// agrega "Prevención de fraude" o "Contabilidad", se suscriben al mismo topic
// sin tocar Transferencias. Eso es DESACOPLAMIENTO.
//
// Consumidor IDEMPOTENTE: la entrega es "al menos una vez", así que un evento
// puede llegar repetido. La clave primaria (id del evento) + ON CONFLICT DO
// NOTHING hace que procesarlo dos veces tenga el mismo efecto que una.

const express = require("express");
const metricas = require("./metricas");
const crypto = require("crypto");
const os = require("os");
const { Pool } = require("pg");
const { crearKafka, TOPIC_TRANSFERENCIAS } = require("./kafka");
const { autenticar, exigirRol } = require("./auth");

const PORT = Number(process.env.PORT || 8080);
const GRUPO = process.env.KAFKA_GRUPO || "auditoria";

function log(nivel, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "auditoria", pod: os.hostname(), msg, ...extra }));
}

// ---------- Base de datos ----------
const pool = new Pool({
  host: process.env.PGHOST || "localhost", port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE,
  max: 5, connectionTimeoutMillis: 3000,
});

// Una conexión INACTIVA del pool puede morir sin que nadie la esté usando
// (failover o reinicio de PostgreSQL, red, o el mesh revocando acceso: fase 10).
// pg emite entonces 'error' en el Pool; sin este manejador Node lo trata como
// error no capturado y MATA el proceso. El pool ya descarta esa conexión y
// abrirá otra en la siguiente consulta: basta con registrarlo.
pool.on("error", (err) => log("warn", "conexión inactiva de PostgreSQL perdida", { error: err.message }));
// Una conexión EN USO (pool.connect()) que muere entre dos consultas emite
// 'error' en ESE cliente, sin el manejador del pool: el proceso caería
// (le pasó a transferencias el 2026-12-04). Con esto, la siguiente consulta
// falla dentro del try/catch y release() descarta la conexión.
pool.on("connect", (c) => c.on("error", (err) => log("warn", "conexión en uso de PostgreSQL perdida", { error: err.message })));
const ESQUEMA = `
CREATE TABLE IF NOT EXISTS eventos (
  id               TEXT PRIMARY KEY,          -- id del evento: la base de la idempotencia
  tipo             TEXT NOT NULL,
  transferencia_id UUID,
  estado           TEXT,
  iniciada_por     TEXT,
  cuenta_origen    TEXT,
  cuenta_destino   TEXT,
  monto            NUMERIC(18,2),
  moneda           CHAR(3),
  request_id       TEXT,
  datos            JSONB NOT NULL,            -- el evento completo, tal cual llegó
  ocurrido_en      TIMESTAMPTZ,
  recibido_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  particion        INT,
  offset_kafka     BIGINT,
  consumido_por    TEXT
);
CREATE INDEX IF NOT EXISTS idx_aud_transferencia ON eventos (transferencia_id);
CREATE INDEX IF NOT EXISTS idx_aud_fecha ON eventos (ocurrido_en DESC);
`;
let bdLista = false;
async function iniciarBd() {
  try {
    const c = await pool.connect();
    try { await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(616161)"); await c.query(ESQUEMA); await c.query("COMMIT"); }
    catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
    bdLista = true;
    log("info", "PostgreSQL listo");
    iniciarConsumidor();
  } catch (err) {
    log("error", "PostgreSQL no disponible, reintento en 5 s", { error: err.message });
    setTimeout(iniciarBd, 5000);
  }
}

// ---------- Consumidor Kafka ----------
const stats = { guardados: 0, duplicadosIgnorados: 0, conectado: false, particiones: [] };
const eventosConsumidos = metricas.crearContador("nubebank_eventos_consumidos_total",
  "Eventos leídos de Kafka (guardado = nuevo, duplicado = ignorado por idempotencia)", ["resultado"],
  [{ resultado: "guardado" }, { resultado: "duplicado" }]);
let consumidor = null;

async function iniciarConsumidor() {
  try {
    consumidor = crearKafka(`auditoria-${os.hostname()}`).consumer({
      kafkaJS: {
        groupId: GRUPO,          // todas las réplicas comparten grupo: se REPARTEN las particiones
        fromBeginning: true,     // un grupo nuevo empieza por el primer evento: auditoría quiere TODO
      },
    });
    await consumidor.connect();
    await consumidor.subscribe({ topics: [TOPIC_TRANSFERENCIAS] });
    stats.conectado = true;
    log("info", "Consumidor Kafka conectado", { grupo: GRUPO, topic: TOPIC_TRANSFERENCIAS });
    await consumidor.run({
      eachMessage: async ({ partition, message }) => {
        const ev = JSON.parse(message.value.toString());
        const r = await pool.query(
          `INSERT INTO eventos (id, tipo, transferencia_id, estado, iniciada_por, cuenta_origen, cuenta_destino,
                                monto, moneda, request_id, datos, ocurrido_en, particion, offset_kafka, consumido_por)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (id) DO NOTHING`,
          [ev.id, ev.tipo, ev.transferenciaId, ev.estado, ev.iniciadaPor, ev.cuentaOrigen, ev.cuentaDestino,
           ev.monto, ev.moneda, ev.requestId, ev, ev.fecha, partition, message.offset, os.hostname()]);
        eventosConsumidos.inc({ resultado: r.rowCount ? "guardado" : "duplicado" });
        if (r.rowCount) stats.guardados++;
        else { stats.duplicadosIgnorados++; log("info", "evento repetido ignorado (idempotencia)", { id: ev.id }); }
        // Si el INSERT lanza error, eachMessage falla y el mensaje se reintenta:
        // el offset solo avanza cuando el evento quedó guardado.
      },
    });
  } catch (err) {
    stats.conectado = false;
    log("warn", "Kafka no disponible, reintento en 10 s", { error: err.message });
    setTimeout(iniciarConsumidor, 10000);
  }
}

// ---------- API ----------
const app = express();
app.use(metricas.medirHttp);   // latencia y conteo de cada petición
metricas.exponer();           // GET /metrics en el puerto 9464 (aparte de la API)
app.use((req, res, next) => {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();
  res.set("X-Request-Id", req.id);
  next();
});
app.use(express.static("public"));

app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));
app.get("/salud/listo", async (req, res) => {
  try { if (!bdLista) throw new Error("sin BD"); await pool.query("SELECT 1"); res.json({ estado: "listo" }); }
  catch (err) { res.status(503).json({ estado: "no-listo", error: err.message }); }
});

app.get("/api/auditoria/info", (req, res) =>
  res.json({ servicio: "auditoria", version: "1.0.0", pod: os.hostname(), grupo: GRUPO, ...stats }));

// Solo ejecutivos consultan la auditoría.
app.use("/api/auditoria", autenticar, exigirRol("ejecutivo"));

app.get("/api/auditoria", async (req, res) => {
  const params = [];
  let where = "";
  if (req.query.transferencia) { params.push(String(req.query.transferencia)); where = "WHERE transferencia_id::text = $1"; }
  const limite = Math.min(Number(req.query.limite) || 100, 500);
  const r = await pool.query(
    `SELECT id, tipo, transferencia_id, estado, iniciada_por, cuenta_origen, cuenta_destino, monto, moneda,
            request_id, datos->>'detalle' AS detalle, ocurrido_en, recibido_en, particion, offset_kafka, consumido_por
     FROM eventos ${where} ORDER BY ocurrido_en DESC, id DESC LIMIT ${limite}`, params);
  res.json(r.rows);
});

app.get("/api/auditoria/resumen", async (req, res) => {
  const r = await pool.query(
    `SELECT estado, count(*)::int AS eventos, count(DISTINCT transferencia_id)::int AS transferencias
     FROM eventos GROUP BY estado ORDER BY estado`);
  const p = await pool.query("SELECT particion, count(*)::int AS eventos FROM eventos GROUP BY particion ORDER BY particion");
  res.json({ porEstado: r.rows, porParticion: p.rows, ...stats });
});

app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, req, res, next) => { log("error", "error no controlado", { error: err.message }); res.status(500).json({ error: "Error interno" }); });

const server = app.listen(PORT, () => log("info", "Servicio Auditoría escuchando", { puerto: PORT }));
iniciarBd();

process.on("SIGTERM", () => {
  log("info", "SIGTERM: cerrando consumidor (Kafka reasigna sus particiones a otra réplica)");
  server.close(async () => {
    if (consumidor) await consumidor.disconnect().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15000).unref();
});

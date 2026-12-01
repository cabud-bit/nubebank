// =====================================================================
//  PATRÓN OUTBOX: publicar eventos en Kafka sin perder ni inventar ninguno
// =====================================================================
// El problema ("dual write"): al completar una transferencia hay que
//   1) guardar el nuevo estado en PostgreSQL  y  2) avisar a Kafka.
// Son dos sistemas distintos, sin transacción común:
//   - Si guardo y LUEGO Kafka falla  -> el resto del banco nunca se entera.
//   - Si aviso a Kafka y LUEGO PostgreSQL falla -> anuncié algo que no pasó.
//
// La solución: NO hablar con Kafka dentro de la operación de negocio.
//   a) En la MISMA transacción que cambia el estado se inserta el evento en
//      una tabla "outbox" (aquí: transferencia_eventos, ya lo hacíamos).
//      O se guardan los dos, o ninguno. Atómico.
//   b) Un proceso aparte (este "publicador") lee la outbox, publica en Kafka
//      y marca los eventos como publicados.
//
// Garantía resultante: "al menos una vez" (at-least-once). Si el pod muere
// entre publicar y marcar, el evento se publicará de nuevo -> los
// consumidores deben ser IDEMPOTENTES (deduplicar por id del evento).

const os = require("os");
const { pool } = require("./db");
const { crearKafka, TOPIC_TRANSFERENCIAS } = require("./kafka");
const metricas = require("./metricas");
const publicadosTotal = metricas.crearContador("nubebank_eventos_publicados_total", "Eventos publicados en Kafka desde la outbox");
const erroresPublicacion = metricas.crearContador("nubebank_eventos_errores_publicacion_total", "Intentos fallidos de publicar en Kafka");

let productor = null;
let conectado = false;
const stats = { publicados: 0, ultimoError: null };

async function conectar(log) {
  try {
    productor = crearKafka(`transferencias-${os.hostname()}`).producer({
      "message.timeout.ms": 10000,            // no esperar más de 10 s por un ack
      kafkaJS: {
        idempotent: true,                     // reintentos sin duplicar en Kafka
        acks: -1,                             // "all": confirmado por las réplicas en sincronía
      },
    });
    await productor.connect();
    conectado = true;
    log("info", "Productor Kafka conectado", { topic: TOPIC_TRANSFERENCIAS });
  } catch (err) {
    conectado = false;
    stats.ultimoError = err.message;
    log("warn", "Kafka no disponible, reintento en 10 s", { error: err.message });
    setTimeout(() => conectar(log), 10000);
  }
}

// Evento con forma parecida a CloudEvents (estándar de la CNCF).
function aMensaje(e) {
  const evento = {
    id: `te-${e.id}`,                                   // id ÚNICO del evento -> deduplicación
    tipo: `nubebank.transferencia.${e.estado.toLowerCase()}`,
    fuente: "transferencias",
    fecha: e.fecha,
    transferenciaId: e.transferencia_id,
    estado: e.estado,
    detalle: e.detalle,
    cuentaOrigen: e.cuenta_origen,
    cuentaDestino: e.cuenta_destino,
    monto: e.monto,                                     // texto, nunca float
    moneda: e.moneda,
    motivo: e.motivo,
    descripcion: e.descripcion,
    iniciadaPor: e.iniciada_por,
    requestId: e.request_id,
    pod: e.pod,
  };
  return {
    key: e.transferencia_id,           // misma transferencia -> misma partición -> orden garantizado
    value: JSON.stringify(evento),
    headers: { "ce-type": evento.tipo, "x-request-id": e.request_id || "" },
  };
}

let trabajando = false;
async function publicarPendientes(log) {
  if (!conectado || trabajando) return;
  trabajando = true;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Solo UN publicador a la vez (entre todas las réplicas): si dos pods
    // publicaran en paralelo, los eventos de una transferencia podrían salir
    // desordenados. El "advisory lock" de PostgreSQL elige a uno; el otro espera su turno.
    const lock = await c.query("SELECT pg_try_advisory_xact_lock(515151) AS ok");
    if (!lock.rows[0].ok) { await c.query("ROLLBACK"); return; }

    const r = await c.query(
      `SELECT e.id, e.transferencia_id, e.estado, e.detalle, e.pod, e.fecha,
              t.cuenta_origen, t.cuenta_destino, t.monto, t.moneda, t.motivo, t.descripcion,
              t.iniciada_por, t.request_id
       FROM transferencia_eventos e JOIN transferencias t ON t.id = e.transferencia_id
       WHERE e.publicado_en IS NULL
       ORDER BY e.id
       LIMIT 200`);
    if (!r.rowCount) { await c.query("COMMIT"); return; }

    await productor.send({ topic: TOPIC_TRANSFERENCIAS, messages: r.rows.map(aMensaje) });
    await c.query("UPDATE transferencia_eventos SET publicado_en = now() WHERE id = ANY($1)", [r.rows.map((x) => x.id)]);
    await c.query("COMMIT");
    stats.publicados += r.rowCount;
    publicadosTotal.inc(r.rowCount);
    stats.ultimoError = null;
    log("info", "eventos publicados en Kafka", { cantidad: r.rowCount, desdeId: r.rows[0].id, hastaId: r.rows.at(-1).id });
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    stats.ultimoError = err.message;
    erroresPublicacion.inc();
    log("warn", "no se pudieron publicar eventos; quedan en la outbox y se reintentará", { error: err.message });
  } finally {
    c.release();
    trabajando = false;
  }
}

async function pendientes() {
  const r = await pool.query("SELECT count(*)::int AS n FROM transferencia_eventos WHERE publicado_en IS NULL");
  return r.rows[0].n;
}

async function detener() {
  if (productor && conectado) await productor.disconnect().catch(() => {});
}

module.exports = { conectar, publicarPendientes, pendientes, detener, stats, estaConectado: () => conectado };

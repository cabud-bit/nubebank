// =====================================================================
//  NubeBank (ficticio) - Microservicio de NOTIFICACIONES
// =====================================================================
// Escucha los eventos de transferencias y "envía" avisos a los clientes
// (simulado: se registra en el log como si saliera un email/push).
//
// Diferencias con Auditoría, a propósito:
//  - Grupo de consumidores PROPIO ("notificaciones"): recibe TODOS los
//    eventos, igual que Auditoría, pero lleva su propio avance (offset).
//    Si Notificaciones se cae, Auditoría sigue como si nada, y viceversa.
//  - fromBeginning: true (auto.offset.reset = earliest).
//    LECCIÓN APRENDIDA EN LA FASE 5: la primera versión usaba "false" (empezar
//    por lo más nuevo) para no avisar transferencias viejas. Pero "lo más nuevo"
//    se evalúa POR PARTICIÓN y solo cuando el grupo no tiene offset guardado en
//    ella: una partición que aún no había recibido nada quedó sin offset, el
//    servicio se apagó, llegaron eventos, y al volver los SALTÓ (avisos perdidos).
//    Lo correcto: "earliest" (nunca se salta nada) y, para no reenviar la
//    historia al estrenar el servicio, fijar los offsets iniciales del grupo UNA
//    vez en la puesta en marcha:
//      kafka-consumer-groups.sh --group notificaciones --reset-offsets --to-latest --execute
//  - Sin base de datos: la deduplicación es en memoria (últimos 10.000 ids).
//    Es un compromiso consciente: si el pod se reinicia justo tras un envío
//    y antes de confirmar el offset, ese aviso podría repetirse. Para un aviso
//    es aceptable; para mover dinero, NO lo sería.

const express = require("express");
const metricas = require("./metricas");
const os = require("os");
const { crearKafka, TOPIC_TRANSFERENCIAS } = require("./kafka");
const { autenticar, exigirRol } = require("./auth");

const PORT = Number(process.env.PORT || 8080);
const GRUPO = process.env.KAFKA_GRUPO || "notificaciones";

function log(nivel, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "notificaciones", pod: os.hostname(), msg, ...extra }));
}

const fmt = (monto, moneda) => {
  const [ent, dec = "00"] = String(monto).split(".");
  const miles = ent.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return moneda === "CLP" ? `$${miles}` : `US$${miles},${dec}`;
};

// Qué aviso corresponde a cada evento (solo estados finales interesan al cliente).
function avisos(ev) {
  const m = fmt(ev.monto, ev.moneda);
  switch (ev.estado) {
    case "COMPLETADA":
      return [
        { para: `titular de ${ev.cuentaOrigen}`, canal: "push", mensaje: `Transferiste ${m} a la cuenta ${ev.cuentaDestino}.` },
        { para: `titular de ${ev.cuentaDestino}`, canal: "push", mensaje: `Recibiste ${m} desde la cuenta ${ev.cuentaOrigen}.` },
      ];
    case "RECHAZADA":
      return [{ para: `titular de ${ev.cuentaOrigen}`, canal: "email", mensaje: `Tu transferencia de ${m} fue rechazada: ${ev.motivo || "sin detalle"}.` }];
    case "REVERSADA":
      return [{ para: `titular de ${ev.cuentaOrigen}`, canal: "email", mensaje: `No pudimos abonar tu transferencia de ${m}; te devolvimos el dinero.` }];
    default:
      return []; // PENDIENTE, DEBITADA, COMPENSANDO: estados internos, no se avisa
  }
}

// ---------- Estado en memoria ----------
const stats = { enviadas: 0, eventosIgnorados: 0, duplicadosIgnorados: 0, conectado: false };
const enviadasTotal = metricas.crearContador("nubebank_notificaciones_enviadas_total", "Avisos enviados a clientes", ["canal"], [{ canal: "push" }, { canal: "email" }]);
const recientes = [];                    // últimas 100 notificaciones (para el back-office)
const vistos = new Set(); const ordenVistos = [];
function marcarVisto(id) {
  vistos.add(id); ordenVistos.push(id);
  if (ordenVistos.length > 10000) vistos.delete(ordenVistos.shift());
}

let consumidor = null;
async function iniciarConsumidor() {
  try {
    consumidor = crearKafka(`notificaciones-${os.hostname()}`).consumer({
      kafkaJS: { groupId: GRUPO, fromBeginning: true },
    });
    await consumidor.connect();
    await consumidor.subscribe({ topics: [TOPIC_TRANSFERENCIAS] });
    stats.conectado = true;
    log("info", "Consumidor Kafka conectado", { grupo: GRUPO, topic: TOPIC_TRANSFERENCIAS });
    await consumidor.run({
      eachMessage: async ({ partition, message }) => {
        const ev = JSON.parse(message.value.toString());
        if (vistos.has(ev.id)) { stats.duplicadosIgnorados++; return; }
        const lista = avisos(ev);
        if (!lista.length) { stats.eventosIgnorados++; marcarVisto(ev.id); return; }
        for (const a of lista) {
          // Aquí iría la llamada real al proveedor de email/SMS/push.
          log("info", "notificación enviada", { ...a, evento: ev.id, transferencia: ev.transferenciaId, requestId: ev.requestId, particion: partition });
          recientes.unshift({ ...a, fecha: new Date().toISOString(), evento: ev.id, transferencia: ev.transferenciaId, pod: os.hostname() });
          stats.enviadas++;
          enviadasTotal.inc({ canal: a.canal });
        }
        recientes.length = Math.min(recientes.length, 100);
        marcarVisto(ev.id);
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
app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));
app.get("/salud/listo", (req, res) => res.json({ estado: "listo" }));
app.get("/api/notificaciones/info", (req, res) =>
  res.json({ servicio: "notificaciones", version: "1.1.0", pod: os.hostname(), grupo: GRUPO, ...stats }));
app.get("/api/notificaciones", autenticar, exigirRol("ejecutivo"), (req, res) => res.json(recientes));
app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));

const server = app.listen(PORT, () => log("info", "Servicio Notificaciones escuchando", { puerto: PORT }));
iniciarConsumidor();

process.on("SIGTERM", () => {
  log("info", "SIGTERM: cerrando consumidor");
  server.close(async () => {
    if (consumidor) await consumidor.disconnect().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15000).unref();
});

// =====================================================================
//  NubeBank (ficticio) - Microservicio de TRANSFERENCIAS
// =====================================================================
// Orquesta transferencias entre cuentas usando el patrón Saga (ver saga.js).
// Tiene su PROPIA base de datos (estado de cada transferencia + eventos);
// el dinero en sí lo mueve el servicio Cuentas.

const express = require("express");
const metricas = require("./metricas");
const crypto = require("crypto");
const os = require("os");
const { pool, migrar } = require("./db");
const { avanzar, TERMINALES } = require("./saga");
const cuentas = require("./cuentas-api");
const { autenticar, exigirRol, tieneRol } = require("./auth");
const publicador = require("./publicador");
// Métrica de SEGURIDAD: un pico de intentos de operar cuentas ajenas es una señal de ataque.
const accesoIndebido = metricas.crearContador("nubebank_intentos_acceso_indebido_total",
  "Intentos de operar sobre recursos de otro cliente (403)", ["operacion"],
  [{ operacion: "transferir_desde_cuenta_ajena" }]);

const cfg = {
  port: Number(process.env.PORT || 8080),
  logLevel: process.env.LOG_LEVEL || "info",
  // El recuperador retoma transferencias "atascadas" más antiguas que esto.
  umbralRecuperacionSeg: Number(process.env.RECUPERACION_UMBRAL_SEG || 20),
  intervaloRecuperacionMs: Number(process.env.RECUPERACION_INTERVALO_MS || 5000),
};

const niveles = { debug: 10, info: 20, warn: 30, error: 40 };
function log(nivel, msg, extra = {}) {
  if (niveles[nivel] < niveles[cfg.logLevel]) return;
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "transferencias", pod: os.hostname(), msg, ...extra }));
}

class ErrorNegocio extends Error {
  constructor(status, mensaje) { super(mensaje); this.status = status; }
}

let bdLista = false;
async function iniciarBd() {
  try {
    await migrar();
    bdLista = true;
    log("info", "PostgreSQL listo y esquema migrado");
  } catch (err) {
    log("error", "No se pudo preparar PostgreSQL, reintento en 5 s", { error: err.message });
    setTimeout(iniciarBd, 5000);
  }
}

const vista = (t, eventos) => ({
  id: t.id, cuentaOrigen: t.cuenta_origen, cuentaDestino: t.cuenta_destino, monto: t.monto, moneda: t.moneda,
  descripcion: t.descripcion, estado: t.estado, motivo: t.motivo, intentos: t.intentos, iniciadaPor: t.iniciada_por,
  creada: t.creada, actualizada: t.actualizada,
  ...(eventos ? { eventos: eventos.map((e) => ({ estado: e.estado, detalle: e.detalle, pod: e.pod, fecha: e.fecha })) } : {}),
});

const app = express();
app.use(metricas.medirHttp);   // latencia y conteo de cada petición
metricas.exponer();           // GET /metrics en el puerto 9464 (aparte de la API)
app.use(express.json({ limit: "20kb" }));

app.use((req, res, next) => {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();
  res.set("X-Request-Id", req.id);
  const inicio = Date.now();
  res.on("finish", () => {
    if (req.path.startsWith("/salud")) return;
    log("info", "peticion", { requestId: req.id, metodo: req.method, ruta: req.originalUrl, estado: res.statusCode, ms: Date.now() - inicio });
  });
  next();
});

app.use(express.static("public"));

app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));
// Readiness revisa SOLO su propia base. Si Cuentas está caído, este servicio
// sigue "listo": puede aceptar transferencias y terminarlas después.
// (Si dependiera de Cuentas, una caída de Cuentas sacaría también a este
//  servicio del balanceo: fallo en cascada.)
app.get("/salud/listo", async (req, res) => {
  try {
    if (!bdLista) throw new Error("esquema no migrado");
    await pool.query("SELECT 1");
    res.json({ estado: "listo", postgresql: "ok" });
  } catch (err) {
    res.status(503).json({ estado: "no-listo", postgresql: err.message });
  }
});

app.get("/api/transferencias/info", async (req, res) => {
  let enOutbox = null;
  try { if (bdLista) enOutbox = await publicador.pendientes(); } catch { /* sin BD */ }
  res.json({
    servicio: "transferencias", version: "1.2.0", pod: os.hostname(),
    pausaCaosMs: Number(process.env.CAOS_PAUSA_MS || 0),
    kafka: { conectado: publicador.estaConectado(), eventosEnOutbox: enOutbox, publicadosPorEstePod: publicador.stats.publicados, ultimoError: publicador.stats.ultimoError },
  });
});

// Desde aquí todo exige token. Permisos:
//   ejecutivo -> ver todas y transferir desde cualquier cuenta
//   cliente   -> ver las transferencias de SUS cuentas y transferir SOLO desde ellas
app.use("/api/transferencias", autenticar, exigirRol("cliente", "ejecutivo"));

app.use("/api", (req, res, next) => {
  if (!bdLista) return res.status(503).json({ error: "Base de datos no disponible" });
  next();
});

// Cuentas del usuario (null = puede ver todas). Se pregunta a Cuentas, que es
// la fuente de verdad de "qué cuenta es de quién".
async function cuentasDelUsuario(req) {
  if (tieneRol(req, "ejecutivo")) return null;
  if (!req.usuario.numeroCliente) return [];
  try {
    const lista = await cuentas.cuentasDeCliente(req.usuario.numeroCliente, req.id);
    return lista.map((c) => c.numeroCuenta);
  } catch (err) {
    throw new ErrorNegocio(503, "El servicio de Cuentas no está disponible, intenta más tarde");
  }
}

// LISTAR: GET /api/transferencias?cuenta=NB...
app.get("/api/transferencias", async (req, res) => {
  const propias = await cuentasDelUsuario(req);
  const params = [];
  const cond = [];
  if (propias) { params.push(propias); cond.push(`(cuenta_origen = ANY($${params.length}) OR cuenta_destino = ANY($${params.length}))`); }
  if (req.query.cuenta) { params.push(String(req.query.cuenta)); cond.push(`(cuenta_origen = $${params.length} OR cuenta_destino = $${params.length})`); }
  const where = cond.length ? "WHERE " + cond.join(" AND ") : "";
  const r = await pool.query(`SELECT * FROM transferencias ${where} ORDER BY creada DESC LIMIT 50`, params);
  res.json(r.rows.map((t) => vista(t)));
});

// DETALLE con su historia de eventos
app.get("/api/transferencias/:id", async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new ErrorNegocio(400, "id inválido");
  const t = await pool.query("SELECT * FROM transferencias WHERE id = $1", [req.params.id]);
  if (!t.rowCount) throw new ErrorNegocio(404, "Transferencia no encontrada");
  const propias = await cuentasDelUsuario(req);
  if (propias && !propias.includes(t.rows[0].cuenta_origen) && !propias.includes(t.rows[0].cuenta_destino)) {
    throw new ErrorNegocio(404, "Transferencia no encontrada");
  }
  const ev = await pool.query("SELECT * FROM transferencia_eventos WHERE transferencia_id = $1 ORDER BY id", [req.params.id]);
  res.json(vista(t.rows[0], ev.rows));
});

// Código HTTP según cómo terminó (o no) la saga.
const statusDe = (estado) => ({ COMPLETADA: 201, RECHAZADA: 422, REVERSADA: 422 }[estado] || 202);

// CREAR TRANSFERENCIA: POST /api/transferencias  (+ cabecera Idempotency-Key)
app.post("/api/transferencias", async (req, res) => {
  const b = req.body || {};
  const origen = String(b.cuentaOrigen || "").trim();
  const destino = String(b.cuentaDestino || "").trim();
  const monto = String(b.monto ?? "").trim();
  const descripcion = b.descripcion ? String(b.descripcion).trim().slice(0, 100) : null;
  const clave = req.get("Idempotency-Key") || null;

  if (!origen || !destino) throw new ErrorNegocio(400, "cuentaOrigen y cuentaDestino son obligatorias");
  if (origen === destino) throw new ErrorNegocio(400, "La cuenta de origen y destino no pueden ser la misma");
  if (!/^\d{1,15}(\.\d{1,2})?$/.test(monto) || /^0+(\.0+)?$/.test(monto)) throw new ErrorNegocio(400, "monto inválido");

  // ¿Ya procesamos esta misma solicitud? (reintento del cliente)
  if (clave) {
    const prev = await pool.query("SELECT * FROM transferencias WHERE clave_idempotencia = $1", [clave]);
    if (prev.rowCount) {
      const t = prev.rows[0];
      return res.status(TERMINALES.includes(t.estado) ? 200 : 202).set("Idempotent-Replay", "true").json(vista(t));
    }
  }

  // Validaciones previas consultando a Cuentas. OJO: el saldo NO se valida
  // aquí (podría cambiar un milisegundo después); lo decide Cuentas al debitar.
  let co, cd;
  try {
    [co, cd] = await Promise.all([cuentas.obtenerCuenta(origen, req.id), cuentas.obtenerCuenta(destino, req.id)]);
  } catch (err) {
    if (err.transitorio) throw new ErrorNegocio(503, "El servicio de Cuentas no está disponible, intenta más tarde");
    if (err.status === 404) throw new ErrorNegocio(422, "La cuenta de origen o destino no existe");
    throw err;
  }
  // AUTORIZACIÓN de negocio: un cliente solo transfiere desde SUS cuentas.
  // (Sin esta línea, cualquiera con sesión podría vaciar la cuenta de otro:
  //  el clásico fallo "IDOR / Broken Object Level Authorization", el nº 1 del OWASP API Top 10.)
  if (!tieneRol(req, "ejecutivo") && co.clienteId !== req.usuario.numeroCliente) {
    log("warn", "intento de transferir desde cuenta ajena", { requestId: req.id, usuario: req.usuario.nombre, origen });
    accesoIndebido.inc({ operacion: "transferir_desde_cuenta_ajena" });
    throw new ErrorNegocio(403, "La cuenta de origen no te pertenece");
  }
  if (co.estado !== "ACTIVA") throw new ErrorNegocio(422, `La cuenta de origen está ${co.estado}`);
  if (cd.estado !== "ACTIVA") throw new ErrorNegocio(422, `La cuenta de destino está ${cd.estado}`);
  if (co.moneda !== cd.moneda) throw new ErrorNegocio(422, `Monedas distintas (${co.moneda} → ${cd.moneda}); NubeBank aún no hace cambio de divisa`);
  if (co.moneda === "CLP" && monto.includes(".")) throw new ErrorNegocio(400, "en CLP el monto no lleva decimales");

  // 1) Registrar la intención ANTES de mover dinero.
  let t;
  try {
    const r = await pool.query(
      `WITH ins AS (
         INSERT INTO transferencias (id, clave_idempotencia, cuenta_origen, cuenta_destino, monto, moneda, descripcion, estado, request_id, iniciada_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDIENTE',$8,$10) RETURNING *
       ), ev AS (
         INSERT INTO transferencia_eventos (transferencia_id, estado, detalle, pod)
         SELECT id, 'PENDIENTE', 'Transferencia registrada', $9 FROM ins
       )
       SELECT * FROM ins`,
      [crypto.randomUUID(), clave, origen, destino, monto, co.moneda, descripcion, req.id, os.hostname(), req.usuario.nombre]);
    t = r.rows[0];
  } catch (err) {
    if (err.code === "23505" && clave) { // otra petición con la misma clave ganó la carrera
      const prev = await pool.query("SELECT * FROM transferencias WHERE clave_idempotencia = $1", [clave]);
      return res.status(202).set("Idempotent-Replay", "true").json(vista(prev.rows[0]));
    }
    throw err;
  }
  log("info", "transferencia registrada", { requestId: req.id, transferencia: t.id, origen, destino, monto });

  // 2) Ejecutar la saga.
  try {
    t = await avanzar(pool, t, req.id);
  } catch (err) {
    if (!err.transitorio) throw err;
    // Cuentas no respondió: la transferencia queda registrada y el
    // recuperador la terminará. Respondemos 202 Accepted ("en proceso").
    await pool.query("UPDATE transferencias SET intentos = intentos + 1 WHERE id = $1", [t.id]);
    log("warn", "saga interrumpida, quedará para el recuperador", { requestId: req.id, transferencia: t.id, error: err.message });
    t = (await pool.query("SELECT * FROM transferencias WHERE id = $1", [t.id])).rows[0];
  }
  log("info", "transferencia procesada", { requestId: req.id, transferencia: t.id, estado: t.estado });
  res.status(statusDe(t.estado)).location(`/api/transferencias/${t.id}`).json(vista(t));
});

app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, req, res, next) => {
  if (err instanceof ErrorNegocio) return res.status(err.status).json({ error: err.message });
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido" });
  log("error", "error no controlado", { requestId: req.id, error: err.message, codigo: err.code });
  res.status(500).json({ error: "Error interno", requestId: req.id });
});

// ---------- RECUPERADOR ----------
// Cada pocos segundos busca transferencias que quedaron a medio camino
// (pod caído, Cuentas sin responder...) y continúa su saga.
// FOR UPDATE SKIP LOCKED: con varias réplicas corriendo el recuperador a la
// vez, cada fila la toma UNA sola; las demás la saltan en vez de esperar.
let recuperando = false;
async function recuperar() {
  if (!bdLista || recuperando) return;
  recuperando = true;
  try {
    for (let i = 0; i < 10; i++) {           // hasta 10 por ciclo
      const c = await pool.connect();
      let hubo = false;
      try {
        await c.query("BEGIN");
        const r = await c.query(
          `SELECT * FROM transferencias
           WHERE estado IN ('PENDIENTE','DEBITADA','COMPENSANDO')
             AND actualizada < now() - make_interval(secs => $1)
           ORDER BY actualizada LIMIT 1
           FOR UPDATE SKIP LOCKED`, [cfg.umbralRecuperacionSeg]);
        if (r.rowCount) {
          hubo = true;
          let t = r.rows[0];
          log("warn", "recuperando transferencia atascada", { transferencia: t.id, estado: t.estado, intentos: t.intentos });
          try {
            t = await avanzar(c, t, t.request_id);
            log("info", "transferencia recuperada", { transferencia: t.id, estado: t.estado, requestId: t.request_id });
          } catch (err) {
            await c.query("UPDATE transferencias SET intentos = intentos + 1, actualizada = now() WHERE id = $1", [t.id]);
            log("warn", "recuperación fallida, se reintentará", { transferencia: t.id, error: err.message });
          }
        }
        await c.query("COMMIT");
      } catch (err) {
        await c.query("ROLLBACK").catch(() => {});
        log("error", "error en el recuperador", { error: err.message });
      } finally {
        c.release();
      }
      if (!hubo) break;
    }
  } finally {
    recuperando = false;
  }
}
const timerRecuperador = setInterval(recuperar, cfg.intervaloRecuperacionMs);

// ---------- Métricas que se calculan al momento del scrape ----------
// Ojo: las 2 réplicas consultan la MISMA base y reportan el mismo valor;
// en PromQL se usa max(...) y no sum(...) para no contarlo doble.
metricas.crearGauge("nubebank_outbox_eventos_pendientes",
  "Eventos en la outbox que aún no se publican en Kafka", async function () {
    try { if (bdLista) this.set(await publicador.pendientes()); } catch { /* sin BD: no se actualiza */ }
  });
metricas.crearGauge("nubebank_sagas_atascadas",
  "Transferencias en un estado intermedio hace más de 60 segundos", async function () {
    try {
      if (!bdLista) return;
      const r = await pool.query(`SELECT count(*)::int AS n FROM transferencias
        WHERE estado IN ('PENDIENTE','DEBITADA','COMPENSANDO') AND actualizada < now() - interval '60 seconds'`);
      this.set(r.rows[0].n);
    } catch { /* sin BD */ }
  });

// ---------- PUBLICADOR DE EVENTOS (outbox -> Kafka) ----------
publicador.conectar(log);
const timerPublicador = setInterval(() => { if (bdLista) publicador.publicarPendientes(log); }, 1000);

const server = app.listen(cfg.port, () => log("info", "Servicio Transferencias escuchando", { puerto: cfg.port }));
iniciarBd();

process.on("SIGTERM", () => {
  log("info", "SIGTERM recibido: apagando ordenadamente");
  clearInterval(timerRecuperador);
  clearInterval(timerPublicador);
  server.close(async () => {
    await publicador.detener();
    await pool.end().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
});

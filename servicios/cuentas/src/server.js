// =====================================================================
//  NubeBank (ficticio) - Microservicio de CUENTAS
// =====================================================================
// Responsabilidad: cuentas bancarias, sus saldos y el libro de movimientos.
// Fuente de verdad del dinero -> PostgreSQL con transacciones ACID.
//
// Depende de Clientes: antes de abrir una cuenta pregunta a SU API si el
// cliente existe y está activo (no lee la base de datos de Clientes).

const express = require("express");
const metricas = require("./metricas");
const crypto = require("crypto");
const os = require("os");
const { pool, migrar, enTransaccion } = require("./db");
const { autenticar, exigirRol, tieneRol, tokenDeServicio } = require("./auth");

// Métricas de negocio
const movimientosTotal = metricas.crearContador("nubebank_movimientos_total",
  "Depósitos y retiros aplicados", ["tipo"], [{ tipo: "DEPOSITO" }, { tipo: "RETIRO" }]);
const movimientosRepetidos = metricas.crearContador("nubebank_movimientos_idempotentes_total",
  "Movimientos reintentados que la idempotencia NO volvió a aplicar", ["tipo"], [{ tipo: "DEPOSITO" }, { tipo: "RETIRO" }]);
const rechazosTotal = metricas.crearContador("nubebank_movimientos_rechazados_total",
  "Movimientos rechazados por reglas de negocio", ["motivo"], [{ motivo: "saldo_insuficiente" }]);

const cfg = {
  port: Number(process.env.PORT || 8080),
  clientesUrl: process.env.CLIENTES_URL || "http://localhost:3001",
  logLevel: process.env.LOG_LEVEL || "info",
  // SOLO para el experimento de concurrencia. Nunca en producción.
  demoInseguro: process.env.DEMO_INSEGURO === "true",
};

// ---------- Logs JSON ----------
const niveles = { debug: 10, info: 20, warn: 30, error: 40 };
function log(nivel, msg, extra = {}) {
  if (niveles[nivel] < niveles[cfg.logLevel]) return;
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "cuentas", pod: os.hostname(), msg, ...extra }));
}

// Error con código HTTP, para responder con claridad.
class ErrorNegocio extends Error {
  constructor(status, mensaje) { super(mensaje); this.status = status; }
}

// ---------- Estado de la base de datos ----------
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

// ---------- Llamada al servicio Clientes ----------
// Siempre con timeout: si Clientes está lento, no queremos que Cuentas
// se quede colgado esperando (los fallos en cascada tumban sistemas enteros).
async function obtenerCliente(id, requestId) {
  let r;
  try {
    r = await fetch(`${cfg.clientesUrl}/api/clientes/${encodeURIComponent(id)}`, {
      headers: {
        "X-Request-Id": requestId,                         // el mismo id viaja entre servicios
        Authorization: `Bearer ${await tokenDeServicio()}`, // Cuentas se identifica como "svc-cuentas"
      },
      signal: AbortSignal.timeout(2000),
    });
  } catch (err) {
    log("warn", "Servicio Clientes no responde", { requestId, error: err.message });
    throw new ErrorNegocio(503, "El servicio de Clientes no está disponible, intenta más tarde");
  }
  if (r.status === 404) return null;
  if (!r.ok) throw new ErrorNegocio(502, `Clientes respondió ${r.status}`);
  return r.json();
}

// ---------- Validación de montos ----------
// El monto viaja como TEXTO ("1500.50") y se opera en PostgreSQL como NUMERIC.
// Así nunca pasa por un número de punto flotante.
function validarMonto(valor, moneda) {
  const s = String(valor ?? "").trim();
  if (!/^\d{1,15}(\.\d{1,2})?$/.test(s)) throw new ErrorNegocio(400, "monto debe ser un número positivo con hasta 2 decimales");
  if (/^0+(\.0+)?$/.test(s)) throw new ErrorNegocio(400, "monto debe ser mayor que 0");
  if (moneda === "CLP" && s.includes(".")) throw new ErrorNegocio(400, "en CLP el monto no lleva decimales");
  return s;
}

const vistaCuenta = (c) => ({
  numeroCuenta: c.numero_cuenta, clienteId: c.cliente_id, tipo: c.tipo, moneda: c.moneda,
  saldo: c.saldo, estado: c.estado, fechaApertura: c.fecha_apertura,
});
const vistaMov = (m) => ({
  id: m.id, numeroCuenta: m.numero_cuenta, tipo: m.tipo, monto: m.monto, saldoResultante: m.saldo_resultante,
  descripcion: m.descripcion, claveIdempotencia: m.clave_idempotencia, fecha: m.fecha,
});

// ---------- App ----------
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
app.get("/salud/listo", async (req, res) => {
  try {
    if (!bdLista) throw new Error("esquema no migrado");
    await pool.query("SELECT 1");
    res.json({ estado: "listo", postgresql: "ok" });
  } catch (err) {
    res.status(503).json({ estado: "no-listo", postgresql: err.message });
  }
});

app.get("/api/info", (req, res) =>
  res.json({ servicio: "cuentas", version: "1.2.0", pod: os.hostname(), demoInseguro: cfg.demoInseguro }));

// Desde aquí, toda la API exige token. Permisos:
//   ejecutivo -> todo (back-office)
//   servicio  -> consultar cuentas y aplicar depósitos/retiros (lo usa Transferencias)
//   cliente   -> ver SOLO sus cuentas y movimientos (no mueve dinero directamente:
//                para eso usa Transferencias, que valida que la cuenta sea suya)
app.use("/api", autenticar);

app.use("/api", (req, res, next) => {
  if (!bdLista) return res.status(503).json({ error: "Base de datos no disponible" });
  next();
});

// Lee la cuenta y verifica que el usuario pueda verla. A un cliente que pide
// una cuenta ajena se le responde 404 (no revelamos que existe).
async function cuentaVisible(req) {
  const r = await pool.query("SELECT * FROM cuentas WHERE numero_cuenta = $1", [req.params.numero]);
  const c = r.rows[0];
  if (!c) return null;
  if (tieneRol(req, "ejecutivo", "servicio")) return c;
  return c.cliente_id === req.usuario.numeroCliente ? c : null;
}

// LISTAR: GET /api/cuentas?clienteId=CLI-XXXX
app.get("/api/cuentas", async (req, res) => {
  let clienteId = req.query.clienteId ? String(req.query.clienteId) : null;
  if (!tieneRol(req, "ejecutivo", "servicio")) {
    // Un cliente solo puede listar las suyas, diga lo que diga el parámetro.
    if (!req.usuario.numeroCliente) return res.json([]);
    clienteId = req.usuario.numeroCliente;
  }
  const params = clienteId ? [clienteId] : [];
  const where = clienteId ? "WHERE cliente_id = $1" : "";
  const r = await pool.query(`SELECT * FROM cuentas ${where} ORDER BY fecha_apertura DESC LIMIT 200`, params);
  res.json(r.rows.map(vistaCuenta));
});

// CONSULTAR UNA
app.get("/api/cuentas/:numero", async (req, res) => {
  const c = await cuentaVisible(req);
  if (!c) return res.status(404).json({ error: "Cuenta no encontrada" });
  res.json(vistaCuenta(c));
});

// ABRIR CUENTA: POST /api/cuentas { clienteId, tipo, moneda }
app.post("/api/cuentas", exigirRol("ejecutivo"), async (req, res) => {
  const { clienteId, tipo = "VISTA", moneda = "CLP" } = req.body || {};
  if (!clienteId) throw new ErrorNegocio(400, "clienteId es obligatorio");
  if (!["CORRIENTE", "VISTA", "AHORRO"].includes(tipo)) throw new ErrorNegocio(400, "tipo debe ser CORRIENTE, VISTA o AHORRO");
  if (!["CLP", "USD"].includes(moneda)) throw new ErrorNegocio(400, "moneda debe ser CLP o USD");

  const cliente = await obtenerCliente(String(clienteId), req.id);
  if (!cliente) throw new ErrorNegocio(422, "El cliente no existe");
  if (cliente.estado !== "ACTIVO") throw new ErrorNegocio(422, "El cliente no está activo");

  // Número de cuenta aleatorio; si choca con uno existente (UNIQUE), se reintenta.
  for (let intento = 0; intento < 5; intento++) {
    const numero = "NB" + crypto.randomInt(0, 1e10).toString().padStart(10, "0");
    try {
      const r = await pool.query(
        "INSERT INTO cuentas (numero_cuenta, cliente_id, tipo, moneda) VALUES ($1,$2,$3,$4) RETURNING *",
        [numero, cliente.numeroCliente, tipo, moneda]
      );
      log("info", "cuenta abierta", { requestId: req.id, numeroCuenta: numero, clienteId: cliente.numeroCliente });
      return res.status(201).location(`/api/cuentas/${numero}`).json(vistaCuenta(r.rows[0]));
    } catch (err) {
      if (err.code !== "23505") throw err; // 23505 = unique_violation
    }
  }
  throw new ErrorNegocio(500, "No se pudo generar un número de cuenta");
});

// BLOQUEAR / DESBLOQUEAR: PATCH /api/cuentas/:numero/estado { estado: "BLOQUEADA" | "ACTIVA" }
// Una cuenta bloqueada no acepta depósitos ni retiros (ej.: sospecha de fraude).
app.patch("/api/cuentas/:numero/estado", exigirRol("ejecutivo"), async (req, res) => {
  const estado = req.body?.estado;
  if (!["ACTIVA", "BLOQUEADA"].includes(estado)) throw new ErrorNegocio(400, "estado debe ser ACTIVA o BLOQUEADA");
  const r = await pool.query(
    "UPDATE cuentas SET estado = $2 WHERE numero_cuenta = $1 AND estado <> 'CERRADA' RETURNING *",
    [req.params.numero, estado]);
  if (!r.rowCount) throw new ErrorNegocio(404, "Cuenta no encontrada o cerrada");
  log("info", "estado de cuenta cambiado", { requestId: req.id, numeroCuenta: req.params.numero, estado });
  res.json(vistaCuenta(r.rows[0]));
});

// MOVIMIENTOS DE UNA CUENTA
app.get("/api/cuentas/:numero/movimientos", async (req, res) => {
  if (!(await cuentaVisible(req))) return res.status(404).json({ error: "Cuenta no encontrada" });
  const r = await pool.query(
    `SELECT m.*, c.numero_cuenta FROM movimientos m JOIN cuentas c ON c.id = m.cuenta_id
     WHERE c.numero_cuenta = $1 ORDER BY m.id DESC LIMIT 100`, [req.params.numero]);
  res.json(r.rows.map(vistaMov));
});

// ---------- El corazón: aplicar un movimiento de forma SEGURA ----------
// Todo ocurre en UNA transacción:
//  1. Si la clave de idempotencia ya se usó, se devuelve el movimiento original.
//  2. UPDATE ... SET saldo = saldo - monto WHERE ... AND saldo >= monto
//     -> PostgreSQL bloquea la fila: si llegan 20 retiros a la vez, se
//        aplican de a uno y cada uno ve el saldo real. Nunca queda negativo.
//  3. INSERT en el libro de movimientos.
//  4. COMMIT. Si algo falla en el medio: ROLLBACK, como si nada hubiera pasado.
async function aplicarMovimiento({ numero, tipo, monto, descripcion, clave, requestId }) {
  const pre = await pool.query("SELECT moneda FROM cuentas WHERE numero_cuenta = $1", [numero]);
  if (!pre.rowCount) throw new ErrorNegocio(404, "Cuenta no encontrada");
  const montoOk = validarMonto(monto, pre.rows[0].moneda);

  try {
    return await enTransaccion(async (c) => {
      if (clave) {
        const prev = await c.query(
          `SELECT m.*, cu.numero_cuenta FROM movimientos m JOIN cuentas cu ON cu.id = m.cuenta_id
           WHERE m.clave_idempotencia = $1`, [clave]);
        if (prev.rowCount) return { repetido: true, mov: prev.rows[0] };
      }

      const operacion = tipo === "DEPOSITO" ? "saldo + $2" : "saldo - $2";
      const condicionSaldo = tipo === "RETIRO" ? "AND saldo >= $2" : "";
      const upd = await c.query(
        `UPDATE cuentas SET saldo = ${operacion}
         WHERE numero_cuenta = $1 AND estado = 'ACTIVA' ${condicionSaldo}
         RETURNING id, saldo`, [numero, montoOk]);

      if (!upd.rowCount) {
        const e = await c.query("SELECT estado FROM cuentas WHERE numero_cuenta = $1", [numero]);
        if (e.rows[0].estado !== "ACTIVA") throw new ErrorNegocio(422, `La cuenta está ${e.rows[0].estado}`);
        rechazosTotal.inc({ motivo: "saldo_insuficiente" });
        throw new ErrorNegocio(422, "Saldo insuficiente");
      }

      const ins = await c.query(
        `INSERT INTO movimientos (cuenta_id, tipo, monto, saldo_resultante, descripcion, clave_idempotencia, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *, $8::text AS numero_cuenta`,
        [upd.rows[0].id, tipo, montoOk, upd.rows[0].saldo, descripcion || null, clave || null, requestId, numero]);
      return { repetido: false, mov: ins.rows[0] };
    });
  } catch (err) {
    // Dos peticiones con la misma clave al MISMO tiempo: la segunda choca con
    // el UNIQUE, su transacción entera se deshace (incluido el UPDATE del saldo)
    // y devolvemos el movimiento que sí quedó.
    if (err.code === "23505" && clave) {
      const prev = await pool.query(
        `SELECT m.*, cu.numero_cuenta FROM movimientos m JOIN cuentas cu ON cu.id = m.cuenta_id
         WHERE m.clave_idempotencia = $1`, [clave]);
      if (prev.rowCount) return { repetido: true, mov: prev.rows[0] };
    }
    throw err;
  }
}

function rutaMovimiento(tipo) {
  return async (req, res) => {
    const { repetido, mov } = await aplicarMovimiento({
      numero: req.params.numero, tipo,
      monto: req.body?.monto, descripcion: req.body?.descripcion ? String(req.body.descripcion).slice(0, 140) : null,
      clave: req.get("Idempotency-Key") || null, requestId: req.id,
    });
    if (!repetido) movimientosTotal.inc({ tipo });
    else movimientosRepetidos.inc({ tipo });
    if (!repetido) log("info", "movimiento aplicado", { requestId: req.id, numeroCuenta: req.params.numero, tipo, monto: mov.monto });
    res.status(repetido ? 200 : 201).set("Idempotent-Replay", String(repetido)).json(vistaMov(mov));
  };
}
// Mover dinero directamente: solo ejecutivos (caja) y servicios internos.
app.post("/api/cuentas/:numero/depositos", exigirRol("ejecutivo", "servicio"), rutaMovimiento("DEPOSITO"));
app.post("/api/cuentas/:numero/retiros", exigirRol("ejecutivo", "servicio"), rutaMovimiento("RETIRO"));

// ---------- ⚠️ ANTIPATRÓN, solo para el experimento de la fase 2 ----------
// "Leer saldo -> calcular en JavaScript -> escribir saldo", sin transacción
// ni bloqueo. Con peticiones simultáneas se pierden actualizaciones.
if (cfg.demoInseguro) {
  log("warn", "DEMO_INSEGURO activo: endpoint /retiros-inseguro habilitado");
  app.post("/api/cuentas/:numero/retiros-inseguro", async (req, res) => {
    const monto = Number(req.body?.monto);
    const r = await pool.query("SELECT id, saldo FROM cuentas WHERE numero_cuenta = $1", [req.params.numero]);
    if (!r.rowCount) return res.status(404).json({ error: "Cuenta no encontrada" });
    const saldo = Number(r.rows[0].saldo);              // float: otro error
    await new Promise((ok) => setTimeout(ok, 50));      // simula lógica/latencia entre leer y escribir
    if (saldo < monto) return res.status(422).json({ error: "Saldo insuficiente" });
    const nuevo = saldo - monto;
    await pool.query("UPDATE cuentas SET saldo = $2 WHERE id = $1", [r.rows[0].id, nuevo]);
    await pool.query(
      "INSERT INTO movimientos (cuenta_id, tipo, monto, saldo_resultante, descripcion) VALUES ($1,'RETIRO',$2,$3,'retiro INSEGURO (demo)')",
      [r.rows[0].id, monto, nuevo]);
    res.status(201).json({ saldoCalculado: nuevo });
  });
}

app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, req, res, next) => {
  if (err instanceof ErrorNegocio) return res.status(err.status).json({ error: err.message });
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido" });
  if (err.code === "23514") return res.status(422).json({ error: "Operación rechazada por una regla de la base de datos" }); // check_violation
  log("error", "error no controlado", { requestId: req.id, error: err.message, codigo: err.code });
  res.status(500).json({ error: "Error interno", requestId: req.id });
});

const server = app.listen(cfg.port, () => log("info", "Servicio Cuentas escuchando", { puerto: cfg.port }));
iniciarBd();

process.on("SIGTERM", () => {
  log("info", "SIGTERM recibido: apagando ordenadamente");
  server.close(async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
});

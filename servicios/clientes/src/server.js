// =====================================================================
//  NubeBank (ficticio) - Microservicio de CLIENTES
// =====================================================================
// Responsabilidad única: ser la fuente de verdad de los datos de clientes.
// Otros servicios (Cuentas, Transferencias) NO leen su base de datos:
// le preguntan a este servicio por su API. Eso es "database per service".
//
// Prácticas de producción que ya aplicamos aquí:
//  - Configuración por variables de entorno (12-factor): nada fijo en el código.
//  - Health checks separados: /salud/vivo (liveness) y /salud/listo (readiness).
//  - Logs en JSON con un id de correlación (X-Request-Id) por petición.
//  - Apagado ordenado (SIGTERM) para no cortar peticiones en curso.
//  - Borrado lógico: un banco casi nunca borra un cliente, lo da de baja.

const express = require("express");
const metricas = require("./metricas");
const crypto = require("crypto");
const os = require("os");
const { MongoClient, ObjectId } = require("mongodb");
const { autenticar, exigirRol, tieneRol } = require("./auth");

// ---------- Configuración (viene de ConfigMap y Secret) ----------
const cfg = {
  port: Number(process.env.PORT || 8080),
  mongoHost: process.env.MONGO_HOST || "localhost",
  mongoPort: process.env.MONGO_PORT || "27017",
  mongoUser: process.env.MONGO_USERNAME || "admin",
  mongoPassword: process.env.MONGO_PASSWORD || "",
  mongoDb: process.env.MONGO_DB || "clientes",
  logLevel: process.env.LOG_LEVEL || "info",
};
const mongoUri =
  process.env.MONGODB_URI ||
  `mongodb://${encodeURIComponent(cfg.mongoUser)}:${encodeURIComponent(cfg.mongoPassword)}` +
    `@${cfg.mongoHost}:${cfg.mongoPort}/?authSource=admin`;

// ---------- Logs estructurados (JSON, una línea por evento) ----------
// En OpenShift los logs se recogen de stdout; en JSON se pueden filtrar/buscar.
const niveles = { debug: 10, info: 20, warn: 30, error: 40 };
function log(nivel, msg, extra = {}) {
  if (niveles[nivel] < niveles[cfg.logLevel]) return;
  console.log(JSON.stringify({ ts: new Date().toISOString(), nivel, servicio: "clientes", pod: os.hostname(), msg, ...extra }));
}

// ---------- Base de datos ----------
const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 3000 });
let clientes; // colección

async function conectar() {
  try {
    await client.connect();
    clientes = client.db(cfg.mongoDb).collection("clientes");
    // Índices únicos: la BD garantiza que no haya dos clientes con el mismo documento/email.
    await clientes.createIndex({ tipoDocumento: 1, numeroDocumento: 1 }, { unique: true });
    await clientes.createIndex({ email: 1 }, { unique: true });
    await clientes.createIndex({ numeroCliente: 1 }, { unique: true });
    log("info", "Conectado a MongoDB", { db: cfg.mongoDb });
  } catch (err) {
    log("error", "No se pudo conectar a MongoDB, reintento en 5 s", { error: err.message });
    setTimeout(conectar, 5000);
  }
}

// ---------- Validación ----------
const TIPOS_DOC = ["RUT", "DNI", "PASAPORTE"];
const SEGMENTOS = ["PERSONAS", "PREFERENTE", "PYME"];

function validarCliente(body, parcial = false) {
  const errores = [];
  const out = {};
  const texto = (campo, max) => {
    if (body[campo] === undefined) { if (!parcial) errores.push(`${campo} es obligatorio`); return; }
    const v = String(body[campo]).trim();
    if (!v || v.length > max) errores.push(`${campo} debe tener entre 1 y ${max} caracteres`);
    else out[campo] = v;
  };
  texto("nombre", 60);
  texto("apellido", 60);
  texto("numeroDocumento", 20);
  texto("email", 120);
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) errores.push("email no es válido");
  if (out.email) out.email = out.email.toLowerCase();

  if (body.tipoDocumento !== undefined || !parcial) {
    if (!TIPOS_DOC.includes(body.tipoDocumento)) errores.push(`tipoDocumento debe ser uno de ${TIPOS_DOC.join(", ")}`);
    else out.tipoDocumento = body.tipoDocumento;
  }
  if (body.segmento !== undefined) {
    if (!SEGMENTOS.includes(body.segmento)) errores.push(`segmento debe ser uno de ${SEGMENTOS.join(", ")}`);
    else out.segmento = body.segmento;
  }
  if (body.telefono !== undefined) {
    const t = String(body.telefono).trim();
    if (t.length > 20) errores.push("telefono demasiado largo"); else out.telefono = t;
  }
  return { errores, datos: out };
}

// Lo que se devuelve por la API (sin campos internos de Mongo).
const vista = (c) => ({
  id: c._id, numeroCliente: c.numeroCliente, nombre: c.nombre, apellido: c.apellido,
  tipoDocumento: c.tipoDocumento, numeroDocumento: c.numeroDocumento, email: c.email,
  telefono: c.telefono || null, segmento: c.segmento, estado: c.estado,
  fechaAlta: c.fechaAlta, fechaBaja: c.fechaBaja || null,
});

const filtroId = (id) => (ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { numeroCliente: id });

// ---------- App ----------
const app = express();
app.use(metricas.medirHttp);   // latencia y conteo de cada petición
metricas.exponer();           // GET /metrics en el puerto 9464 (aparte de la API)
app.use(express.json({ limit: "20kb" }));

// Id de correlación: si viene de otro servicio se respeta; si no, se crea.
// Cuando Transferencias llame a Clientes, el mismo id viajará por ambos logs.
app.use((req, res, next) => {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();
  res.set("X-Request-Id", req.id);
  const inicio = Date.now();
  res.on("finish", () => {
    if (req.path.startsWith("/salud")) return; // no ensuciar logs con health checks
    log("info", "peticion", { requestId: req.id, metodo: req.method, ruta: req.originalUrl, estado: res.statusCode, ms: Date.now() - inicio });
  });
  next();
});

app.use(express.static("public"));

// LIVENESS: "¿el proceso está vivo?". NO consulta la BD: si Mongo se cae,
// reiniciar este pod no arregla nada (y reiniciaría todos a la vez).
app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));

// READINESS: "¿puedo recibir tráfico?". Si la BD no responde, el pod sale
// del Service (no le llegan peticiones) pero NO se reinicia.
app.get("/salud/listo", async (req, res) => {
  try {
    if (!clientes) throw new Error("sin conexión");
    await client.db("admin").command({ ping: 1 });
    res.json({ estado: "listo", mongo: "ok" });
  } catch (err) {
    res.status(503).json({ estado: "no-listo", mongo: err.message });
  }
});

// La versión sale del package.json (una sola fuente de verdad; antes estaba
// escrita a mano aquí y se había desactualizado).
const { version } = require("../package.json");
app.get("/api/info", (req, res) => res.json({ servicio: "clientes", version, pod: os.hostname() }));

// Desde aquí, TODA ruta de clientes exige un token válido.
// Permisos:
//   ejecutivo -> todo (back-office)
//   servicio  -> consultar un cliente (lo usa Cuentas al abrir una cuenta)
//   cliente   -> consultar SOLO su propia ficha
app.use("/api/clientes", autenticar);

function requiereBd(req, res, next) {
  if (!clientes) return res.status(503).json({ error: "Base de datos no disponible" });
  next();
}

// LISTAR / BUSCAR: GET /api/clientes?q=texto&estado=ACTIVO
app.get("/api/clientes", exigirRol("ejecutivo"), requiereBd, async (req, res) => {
  const filtro = {};
  if (req.query.estado) filtro.estado = String(req.query.estado).toUpperCase();
  if (req.query.q) {
    const q = String(req.query.q).slice(0, 50).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(q, "i");
    filtro.$or = [{ nombre: rx }, { apellido: rx }, { email: rx }, { numeroDocumento: rx }, { numeroCliente: rx }];
  }
  const lista = await clientes.find(filtro).sort({ fechaAlta: -1 }).limit(200).toArray();
  res.json(lista.map(vista));
});

// CONSULTAR UNO: por id de Mongo o por número de cliente (CLI-XXXXXXXX)
app.get("/api/clientes/:id", exigirRol("ejecutivo", "servicio", "cliente"), requiereBd, async (req, res) => {
  const c = await clientes.findOne(filtroId(req.params.id));
  // Un cliente que pide la ficha de OTRO recibe 404 (no 403): así no puede
  // averiguar qué números de cliente existen (enumeración).
  const esPropio = c && c.numeroCliente === req.usuario.numeroCliente;
  if (!c || (!tieneRol(req, "ejecutivo", "servicio") && !esPropio)) {
    return res.status(404).json({ error: "Cliente no encontrado" });
  }
  res.json(vista(c));
});

// ALTA: POST /api/clientes
app.post("/api/clientes", exigirRol("ejecutivo"), requiereBd, async (req, res) => {
  const { errores, datos } = validarCliente(req.body || {});
  if (errores.length) return res.status(400).json({ error: "Datos inválidos", detalles: errores });
  const nuevo = {
    ...datos,
    segmento: datos.segmento || "PERSONAS",
    numeroCliente: "CLI-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
    estado: "ACTIVO",
    fechaAlta: new Date(),
  };
  try {
    const { insertedId } = await clientes.insertOne(nuevo);
    log("info", "cliente creado", { requestId: req.id, numeroCliente: nuevo.numeroCliente });
    res.status(201).location(`/api/clientes/${insertedId}`).json(vista({ _id: insertedId, ...nuevo }));
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: "Ya existe un cliente con ese documento o email" });
    throw err;
  }
});

// MODIFICAR: PATCH /api/clientes/:id (solo los campos enviados)
app.patch("/api/clientes/:id", exigirRol("ejecutivo"), requiereBd, async (req, res) => {
  const { errores, datos } = validarCliente(req.body || {}, true);
  if (errores.length) return res.status(400).json({ error: "Datos inválidos", detalles: errores });
  if (!Object.keys(datos).length) return res.status(400).json({ error: "Nada que modificar" });
  try {
    const r = await clientes.findOneAndUpdate(
      { ...filtroId(req.params.id), estado: "ACTIVO" },
      { $set: { ...datos, fechaModificacion: new Date() } },
      { returnDocument: "after" }
    );
    if (!r) return res.status(404).json({ error: "Cliente no encontrado o dado de baja" });
    res.json(vista(r));
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: "Documento o email ya usado por otro cliente" });
    throw err;
  }
});

// BAJA (borrado lógico): DELETE /api/clientes/:id
// En banca hay obligación legal de conservar datos por años: se marca INACTIVO.
app.delete("/api/clientes/:id", exigirRol("ejecutivo"), requiereBd, async (req, res) => {
  const r = await clientes.findOneAndUpdate(
    { ...filtroId(req.params.id), estado: "ACTIVO" },
    { $set: { estado: "INACTIVO", fechaBaja: new Date() } },
    { returnDocument: "after" }
  );
  if (!r) return res.status(404).json({ error: "Cliente no encontrado o ya dado de baja" });
  log("info", "cliente dado de baja", { requestId: req.id, numeroCliente: r.numeroCliente });
  res.json(vista(r));
});

app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido" });
  log("error", "error no controlado", { requestId: req.id, error: err.message });
  res.status(500).json({ error: "Error interno", requestId: req.id });
});

// ---------- Arranque y apagado ordenado ----------
const server = app.listen(cfg.port, () => log("info", "Servicio Clientes escuchando", { puerto: cfg.port }));
conectar();

// Kubernetes envía SIGTERM antes de matar el pod (al escalar, actualizar, etc.).
// Dejamos de aceptar conexiones, terminamos las que están en curso y cerramos la BD.
process.on("SIGTERM", () => {
  log("info", "SIGTERM recibido: apagando ordenadamente");
  server.close(async () => {
    await client.close().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
});

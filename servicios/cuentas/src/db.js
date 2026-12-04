// =====================================================================
//  Acceso a PostgreSQL y esquema del servicio Cuentas
// =====================================================================
const { Pool } = require("pg");

// Pool de conexiones: reutiliza conexiones abiertas en vez de abrir una
// por petición (abrir conexiones a PostgreSQL es caro).
// Ojo de arquitecto: max × réplicas debe caber en max_connections de PG
// (aquí 10 × 2 réplicas = 20, PG permite 100 por defecto).
const pool = new Pool({
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || "cuentas",
  password: process.env.PGPASSWORD || "",
  database: process.env.PGDATABASE || "cuentas",
  max: Number(process.env.PG_POOL_MAX || 10),
  connectionTimeoutMillis: 3000,
  idleTimeoutMillis: 30000,
});

// Una conexión INACTIVA del pool puede morir sin que nadie la esté usando
// (failover o reinicio de PostgreSQL, red, o el mesh revocando acceso: fase 10).
// pg emite entonces 'error' en el Pool; sin este manejador Node lo trata como
// error no capturado y MATA el proceso. El pool ya descarta esa conexión y
// abrirá otra en la siguiente consulta: basta con registrarlo.
pool.on("error", (err) => console.error(JSON.stringify({ nivel: "warn", msg: "conexión inactiva de PostgreSQL perdida", error: err.message })));
// Una conexión EN USO (pool.connect()) que muere entre dos consultas emite
// 'error' en ESE cliente, sin el manejador del pool: el proceso caería
// (le pasó a transferencias el 2026-12-04). Con esto, la siguiente consulta
// falla dentro del try/catch y release() descarta la conexión.
pool.on("connect", (c) => c.on("error", (err) => console.error(JSON.stringify({ nivel: "warn", msg: "conexión en uso de PostgreSQL perdida", error: err.message }))));

// Esquema. Las reglas de negocio críticas viven TAMBIÉN en la base:
//  - CHECK (saldo >= 0): aunque el código tenga un bug, la BD no acepta saldos negativos.
//  - NUMERIC(18,2): decimal exacto. NUNCA float para dinero (0.1 + 0.2 = 0.30000000000000004).
//  - clave_idempotencia UNIQUE: el mismo movimiento no puede aplicarse dos veces.
//  - movimientos es un libro mayor "append-only": se inserta, nunca se edita ni borra.
const ESQUEMA = `
CREATE TABLE IF NOT EXISTS cuentas (
  id              BIGSERIAL PRIMARY KEY,
  numero_cuenta   TEXT NOT NULL UNIQUE,
  cliente_id      TEXT NOT NULL,                       -- numeroCliente del servicio Clientes
  tipo            TEXT NOT NULL CHECK (tipo IN ('CORRIENTE','VISTA','AHORRO')),
  moneda          CHAR(3) NOT NULL CHECK (moneda IN ('CLP','USD')),
  saldo           NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (saldo >= 0),
  estado          TEXT NOT NULL DEFAULT 'ACTIVA' CHECK (estado IN ('ACTIVA','BLOQUEADA','CERRADA')),
  fecha_apertura  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cuentas_cliente ON cuentas (cliente_id);

CREATE TABLE IF NOT EXISTS movimientos (
  id                  BIGSERIAL PRIMARY KEY,
  cuenta_id           BIGINT NOT NULL REFERENCES cuentas (id),
  tipo                TEXT NOT NULL CHECK (tipo IN ('DEPOSITO','RETIRO')),
  monto               NUMERIC(18,2) NOT NULL CHECK (monto > 0),
  saldo_resultante    NUMERIC(18,2) NOT NULL,
  descripcion         TEXT,
  clave_idempotencia  TEXT UNIQUE,
  request_id          TEXT,
  fecha               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_movimientos_cuenta ON movimientos (cuenta_id, fecha DESC);
`;

// Migración al arrancar. Con 2+ réplicas arrancando a la vez, el
// "advisory lock" asegura que solo una ejecuta el esquema; la otra espera.
async function migrar() {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(424242)");
    await c.query(ESQUEMA);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

// Ejecuta fn(cliente) dentro de una transacción: o todo, o nada.
async function enTransaccion(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const resultado = await fn(c);
    await c.query("COMMIT");
    return resultado;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

module.exports = { pool, migrar, enTransaccion };

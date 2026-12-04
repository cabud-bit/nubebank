// =====================================================================
//  PostgreSQL del servicio Transferencias
// =====================================================================
const { Pool } = require("pg");

const pool = new Pool({
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || "transferencias",
  password: process.env.PGPASSWORD || "",
  database: process.env.PGDATABASE || "transferencias",
  max: Number(process.env.PG_POOL_MAX || 10),
  connectionTimeoutMillis: 3000,
});

// Una conexión INACTIVA del pool puede morir sin que nadie la esté usando
// (failover o reinicio de PostgreSQL, red, o el mesh revocando acceso: fase 10).
// pg emite entonces 'error' en el Pool; sin este manejador Node lo trata como
// error no capturado y MATA el proceso. El pool ya descarta esa conexión y
// abrirá otra en la siguiente consulta: basta con registrarlo.
pool.on("error", (err) => console.error(JSON.stringify({ nivel: "warn", msg: "conexión inactiva de PostgreSQL perdida", error: err.message })));
// Y una conexión EN USO (sacada con pool.connect(): outbox, recuperador,
// migración) también: si muere entre dos consultas (p. ej. mientras se publica
// en Kafka), pg emite 'error' en ESE cliente, que no tiene el manejador del
// pool. Pasó el 2026-12-04 al reenrolar los pods en el mesh: las 2 réplicas
// cayeron con "Unhandled 'error' event". Con este manejador la siguiente
// consulta falla (la captura el try/catch) y release() descarta la conexión.
pool.on("connect", (c) => c.on("error", (err) => console.error(JSON.stringify({ nivel: "warn", msg: "conexión en uso de PostgreSQL perdida", error: err.message }))));

// La transferencia es una MÁQUINA DE ESTADOS persistida. Si el pod muere
// a mitad de camino, el estado guardado dice exactamente dónde retomar.
//
//   PENDIENTE --débito OK--> DEBITADA --crédito OK--> COMPLETADA
//       |                        |
//       | débito rechazado       | crédito rechazado (definitivo)
//       v                        v
//   RECHAZADA                COMPENSANDO --reverso OK--> REVERSADA
//
// transferencia_eventos guarda la historia de cada paso (auditoría).
const ESQUEMA = `
CREATE TABLE IF NOT EXISTS transferencias (
  id                  UUID PRIMARY KEY,
  clave_idempotencia  TEXT UNIQUE,
  cuenta_origen       TEXT NOT NULL,
  cuenta_destino      TEXT NOT NULL,
  monto               NUMERIC(18,2) NOT NULL CHECK (monto > 0),
  moneda              CHAR(3) NOT NULL,
  descripcion         TEXT,
  estado              TEXT NOT NULL CHECK (estado IN
                        ('PENDIENTE','DEBITADA','COMPLETADA','RECHAZADA','COMPENSANDO','REVERSADA')),
  motivo              TEXT,
  intentos            INT NOT NULL DEFAULT 0,
  request_id          TEXT,
  creada              TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizada         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cuenta_origen <> cuenta_destino)
);
CREATE INDEX IF NOT EXISTS idx_transf_origen ON transferencias (cuenta_origen, creada DESC);
CREATE INDEX IF NOT EXISTS idx_transf_destino ON transferencias (cuenta_destino, creada DESC);
CREATE INDEX IF NOT EXISTS idx_transf_pendientes ON transferencias (actualizada)
  WHERE estado IN ('PENDIENTE','DEBITADA','COMPENSANDO');

CREATE TABLE IF NOT EXISTS transferencia_eventos (
  id                BIGSERIAL PRIMARY KEY,
  transferencia_id  UUID NOT NULL REFERENCES transferencias (id),
  estado            TEXT NOT NULL,
  detalle           TEXT,
  pod               TEXT,
  fecha             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventos_transf ON transferencia_eventos (transferencia_id, id);

-- Fase 4: quién inició la transferencia (auditoría). Migración aditiva:
-- se agrega sin romper filas existentes (quedan en NULL).
ALTER TABLE transferencias ADD COLUMN IF NOT EXISTS iniciada_por TEXT;

-- Fase 5: transferencia_eventos pasa a ser también la OUTBOX.
-- publicado_en NULL = todavía no se publicó en Kafka.
ALTER TABLE transferencia_eventos ADD COLUMN IF NOT EXISTS publicado_en TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_eventos_sin_publicar ON transferencia_eventos (id) WHERE publicado_en IS NULL;
`;

async function migrar() {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(434343)");
    await c.query(ESQUEMA);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

module.exports = { pool, migrar };

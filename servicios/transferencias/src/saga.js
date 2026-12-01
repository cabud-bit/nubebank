// =====================================================================
//  SAGA ORQUESTADA de una transferencia
// =====================================================================
// Problema: el débito y el crédito son DOS llamadas HTTP a Cuentas. No hay
// una transacción ACID que las abarque a ambas (están en otro servicio).
// ¿Qué pasa si el débito sale bien y el crédito falla?
//
// Solución Saga: una secuencia de pasos locales, cada uno con su
// COMPENSACIÓN (la acción que lo deshace semánticamente):
//
//   Paso            Compensación
//   1. Debitar      -> Reverso: devolver el monto al origen
//   2. Acreditar    -> (último paso, no necesita)
//
// Reglas que hacen que funcione:
//  - El estado se PERSISTE después de cada paso (si el pod muere, se retoma).
//  - Cada paso usa una clave de idempotencia DETERMINISTA (`<id>:debito`...),
//    así reintentarlo nunca aplica el movimiento dos veces.
//  - Las compensaciones también son idempotentes y se reintentan hasta lograrse.

const os = require("os");
const cuentas = require("./cuentas-api");

const TERMINALES = ["COMPLETADA", "RECHAZADA", "REVERSADA"];

// Métricas de negocio
const metricas = require("./metricas");
const finalizadas = metricas.crearContador("nubebank_transferencias_finalizadas_total",
  "Transferencias que llegaron a un estado final", ["estado", "moneda"],
  TERMINALES.flatMap((estado) => ["CLP", "USD"].map((moneda) => ({ estado, moneda }))));
const montoTransferido = metricas.crearContador("nubebank_transferencias_monto_total",
  "Suma de montos de transferencias COMPLETADAS (en la unidad de cada moneda)", ["moneda"],
  [{ moneda: "CLP" }, { moneda: "USD" }]);
// Solo para experimentos: pausa entre el débito y el crédito (ventana para "romper" cosas).
const PAUSA_CAOS_MS = Number(process.env.CAOS_PAUSA_MS || 0);
const dormir = (ms) => new Promise((ok) => setTimeout(ok, ms));

// En CLP Cuentas no acepta decimales: "1500.00" -> "1500".
const montoTexto = (t) => (t.moneda === "CLP" ? String(t.monto).replace(/\.0+$/, "") : String(t.monto));

// Cambia de estado SOLO si la transferencia sigue en el estado esperado
// (si otro proceso ya la avanzó, no la pisamos) y registra el evento,
// todo en una sola sentencia SQL (atómica).
async function transicion(db, t, de, a, detalle, motivo = null) {
  const r = await db.query(
    `WITH upd AS (
       UPDATE transferencias SET estado = $3, motivo = COALESCE($4, motivo), actualizada = now()
       WHERE id = $1 AND estado = $2 RETURNING *
     ), ev AS (
       INSERT INTO transferencia_eventos (transferencia_id, estado, detalle, pod)
       SELECT id, estado, $5, $6 FROM upd
     )
     SELECT * FROM upd`,
    [t.id, de, a, motivo, detalle, os.hostname()]);
  if (r.rowCount) {
    const nueva = r.rows[0];
    if (TERMINALES.includes(a)) {
      finalizadas.inc({ estado: a, moneda: nueva.moneda });
      if (a === "COMPLETADA") montoTransferido.inc({ moneda: nueva.moneda }, Number(nueva.monto));
    }
    return nueva;
  }
  return (await db.query("SELECT * FROM transferencias WHERE id = $1", [t.id])).rows[0];
}

// Avanza la saga desde el estado actual hasta un estado final.
// Lanza ErrorTransitorio si Cuentas no responde: la transferencia queda en su
// estado intermedio y el recuperador la retomará más tarde.
async function avanzar(db, t, requestId) {
  const rid = requestId || t.request_id;
  const corto = t.id.slice(0, 8);
  while (!TERMINALES.includes(t.estado)) {
    if (t.estado === "PENDIENTE") {
      // PASO 1: debitar el origen
      try {
        const m = await cuentas.retirar(t.cuenta_origen, montoTexto(t),
          `Transferencia ${corto} a ${t.cuenta_destino}`, `${t.id}:debito`, rid);
        t = await transicion(db, t, "PENDIENTE", "DEBITADA", `Débito aplicado en ${t.cuenta_origen} (saldo ${m.saldoResultante})`);
      } catch (err) {
        if (!err.definitivo) throw err;
        t = await transicion(db, t, "PENDIENTE", "RECHAZADA", `Débito rechazado: ${err.message}`, err.message);
      }
      if (PAUSA_CAOS_MS && t.estado === "DEBITADA") await dormir(PAUSA_CAOS_MS);

    } else if (t.estado === "DEBITADA") {
      // PASO 2: acreditar el destino
      try {
        await cuentas.depositar(t.cuenta_destino, montoTexto(t),
          `Transferencia ${corto} desde ${t.cuenta_origen}`, `${t.id}:credito`, rid);
        t = await transicion(db, t, "DEBITADA", "COMPLETADA", `Crédito aplicado en ${t.cuenta_destino}`);
      } catch (err) {
        if (!err.definitivo) throw err;
        // El crédito NO se puede aplicar: hay que deshacer el débito.
        t = await transicion(db, t, "DEBITADA", "COMPENSANDO", `Crédito rechazado: ${err.message}. Iniciando reverso`, err.message);
      }

    } else if (t.estado === "COMPENSANDO") {
      // COMPENSACIÓN del paso 1: devolver el dinero al origen.
      // Si esto fallara de forma definitiva sería un incidente grave
      // (requiere intervención humana): se deja en COMPENSANDO y se reintenta.
      await cuentas.depositar(t.cuenta_origen, montoTexto(t),
        `Reverso transferencia ${corto}`, `${t.id}:reverso`, rid);
      t = await transicion(db, t, "COMPENSANDO", "REVERSADA", `Monto devuelto a ${t.cuenta_origen}`);
    }
  }
  return t;
}

module.exports = { avanzar, TERMINALES, montoTexto };

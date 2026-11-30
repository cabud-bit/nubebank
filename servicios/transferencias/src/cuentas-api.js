// =====================================================================
//  Cliente HTTP del servicio Cuentas
// =====================================================================
// Clasifica cada fallo en dos tipos, porque la Saga reacciona distinto:
//  - DEFINITIVO (4xx): "saldo insuficiente", "cuenta bloqueada"... reintentar
//    no cambia nada -> la saga rechaza o compensa.
//  - TRANSITORIO (timeout, red, 5xx): quizá funcione en un rato -> se reintenta
//    con la MISMA clave de idempotencia (así nunca se cobra dos veces).

const CUENTAS_URL = process.env.CUENTAS_URL || "http://localhost:3002";
const TIMEOUT_MS = Number(process.env.CUENTAS_TIMEOUT_MS || 3000);

class ErrorDefinitivo extends Error {
  constructor(status, mensaje) { super(mensaje); this.status = status; this.definitivo = true; }
}
class ErrorTransitorio extends Error {
  constructor(mensaje) { super(mensaje); this.transitorio = true; }
}

async function llamar(metodo, ruta, { body, clave, requestId } = {}) {
  const headers = { "X-Request-Id": requestId || "" };
  if (body) headers["Content-Type"] = "application/json";
  if (clave) headers["Idempotency-Key"] = clave;
  let r;
  try {
    r = await fetch(CUENTAS_URL + ruta, {
      method: metodo, headers, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new ErrorTransitorio(`Cuentas no respondió: ${err.message}`);
  }
  const data = await r.json().catch(() => ({}));
  if (r.ok) return data;
  if (r.status >= 500) throw new ErrorTransitorio(`Cuentas respondió ${r.status}: ${data.error || ""}`);
  throw new ErrorDefinitivo(r.status, data.error || `HTTP ${r.status}`);
}

module.exports = {
  ErrorDefinitivo,
  ErrorTransitorio,
  obtenerCuenta: (numero, requestId) => llamar("GET", `/api/cuentas/${encodeURIComponent(numero)}`, { requestId }),
  retirar: (numero, monto, descripcion, clave, requestId) =>
    llamar("POST", `/api/cuentas/${encodeURIComponent(numero)}/retiros`, { body: { monto, descripcion }, clave, requestId }),
  depositar: (numero, monto, descripcion, clave, requestId) =>
    llamar("POST", `/api/cuentas/${encodeURIComponent(numero)}/depositos`, { body: { monto, descripcion }, clave, requestId }),
};

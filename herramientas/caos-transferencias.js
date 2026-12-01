// =====================================================================
//  Carga de TRANSFERENCIAS para experimentos de caos
// =====================================================================
// Uso: node herramientas/caos-transferencias.js <token> <cuentaA> <cuentaB> [segundos=90] [concurrencia=4]
// Cada trabajador transfiere $1 alternando A->B y B->A. Como el dinero solo
// se mueve entre A y B, la SUMA de ambos saldos debe ser exactamente la misma
// al final, pase lo que pase en medio (pods muertos, base caída...).
// Esa es la INVARIANTE que verifica el experimento: el banco no crea ni pierde dinero.
//
// Cada petición lleva su Idempotency-Key; si falla por red se REINTENTA con la
// MISMA clave (como haría una app bien hecha), así un reintento nunca duplica.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");
const crypto = require("crypto");

const [token, A, B, segs = "90", conc = "4"] = process.argv.slice(2);
const GW = process.env.GW || "https://api-nubebank-dev.apps-crc.testing";
const fin = Date.now() + Number(segs) * 1000;
const estados = {}; const porSegundo = {}; const ids = [];
const marca = (k) => { const s = new Date().toLocaleTimeString("es"); (porSegundo[s] ||= {})[k] = (porSegundo[s][k] || 0) + 1; };

async function transferir(origen, destino) {
  const clave = crypto.randomUUID();
  for (let intento = 1; intento <= 5; intento++) {
    try {
      const r = await fetch(`${GW}/api/transferencias`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": clave },
        body: JSON.stringify({ cuentaOrigen: origen, cuentaDestino: destino, monto: "1", descripcion: "caos" }),
        signal: AbortSignal.timeout(15000),
      });
      const d = await r.json().catch(() => ({}));
      if (r.status >= 500 || r.status === 429) { marca(`HTTP ${r.status}`); await new Promise((ok) => setTimeout(ok, 1000 * intento)); continue; }
      if (d.id) ids.push(d.id);
      const e = d.estado || `HTTP ${r.status}`;
      estados[e] = (estados[e] || 0) + 1; marca(e);
      return;
    } catch { marca("error de red"); await new Promise((ok) => setTimeout(ok, 1000 * intento)); }
  }
  estados["agotó reintentos"] = (estados["agotó reintentos"] || 0) + 1;
}

async function trabajador(n) {
  let ida = n % 2 === 0;
  while (Date.now() < fin) { await (ida ? transferir(A, B) : transferir(B, A)); ida = !ida; }
}

Promise.all(Array.from({ length: Number(conc) }, (_, i) => trabajador(i))).then(() => {
  for (const [s, c] of Object.entries(porSegundo)) if (Object.keys(c).some((k) => k !== "COMPLETADA")) console.log(`  ${s}  ${JSON.stringify(c)}`);
  console.log(`RESUMEN: ${JSON.stringify(estados)}`);
  console.log(`IDS: ${ids.join(",")}`);
});

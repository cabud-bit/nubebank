// =====================================================================
//  Generador de carga para NubeBank (autoescalado y experimentos de caos)
// =====================================================================
// Uso:  node herramientas/carga.js <token> [segundos=180] [concurrencia=40] [ruta=/api/cuentas]
// Lanza peticiones GET en paralelo contra el gateway y muestra cada 5 s las
// respuestas OK, los errores y la latencia p95. Al final: resumen por código HTTP.
// Solo para desarrollo (CRC usa un certificado autofirmado).
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const [token, segs = "180", conc = "40", ruta = "/api/cuentas"] = process.argv.slice(2);
if (!token) { console.error("Falta el token"); process.exit(1); }
const URL_BASE = process.env.GW || "https://api-nubebank-dev.apps-crc.testing";
const fin = Date.now() + Number(segs) * 1000;
let ok = 0, err = 0, lat = [];
const total = { ok: 0, codigos: {} };

async function trabajador() {
  while (Date.now() < fin) {
    const t0 = performance.now();
    let codigo;
    try {
      const r = await fetch(URL_BASE + ruta, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      await r.arrayBuffer();
      codigo = r.status;
    } catch (e) { codigo = e.name === "TimeoutError" ? "timeout" : "conexion"; }
    if (codigo === 200) { ok++; total.ok++; } else { err++; total.codigos[codigo] = (total.codigos[codigo] || 0) + 1; }
    lat.push(performance.now() - t0);
  }
}

const reporte = setInterval(() => {
  lat.sort((a, b) => a - b);
  const p95 = lat.length ? lat[Math.floor(lat.length * 0.95)] : 0;
  console.log(`${new Date().toLocaleTimeString("es")}  ${String(ok).padStart(5)} ok  ${String(err).padStart(4)} errores  p95 ${p95.toFixed(0)} ms`);
  ok = 0; err = 0; lat = [];
}, 5000);

Promise.all(Array.from({ length: Number(conc) }, trabajador)).then(() => {
  clearInterval(reporte);
  const errores = Object.values(total.codigos).reduce((a, b) => a + b, 0);
  const pct = ((100 * errores) / (total.ok + errores || 1)).toFixed(3);
  console.log(`RESUMEN: ${total.ok} OK, ${errores} errores (${pct} %) ${JSON.stringify(total.codigos)}`);
});

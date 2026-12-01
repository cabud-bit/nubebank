// =====================================================================
//  Generador de carga para NubeBank (prueba de autoescalado)
// =====================================================================
// Uso:  node herramientas/carga.js <token> [segundos=180] [concurrencia=40] [ruta=/api/cuentas]
// Lanza peticiones en paralelo contra el gateway con un token de acceso y
// muestra cada 10 s cuántas por segundo se atendieron y su latencia.
// Solo para el entorno de desarrollo (CRC usa un certificado autofirmado).
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const [token, segs = "180", conc = "40", ruta = "/api/cuentas"] = process.argv.slice(2);
if (!token) { console.error("Falta el token"); process.exit(1); }
const URL_BASE = process.env.GW || "https://api-nubebank-dev.apps-crc.testing";
const fin = Date.now() + Number(segs) * 1000;
let ok = 0, err = 0, lat = [];

async function trabajador() {
  while (Date.now() < fin) {
    const t0 = performance.now();
    try {
      const r = await fetch(URL_BASE + ruta, { headers: { Authorization: `Bearer ${token}` } });
      await r.arrayBuffer();
      r.ok ? ok++ : err++;
    } catch { err++; }
    lat.push(performance.now() - t0);
  }
}

const reporte = setInterval(() => {
  lat.sort((a, b) => a - b);
  const p95 = lat.length ? lat[Math.floor(lat.length * 0.95)] : 0;
  console.log(`${new Date().toLocaleTimeString("es")}  ${(ok / 10).toFixed(0).padStart(4)} ok/s  ${String(err).padStart(4)} errores  p95 ${p95.toFixed(0)} ms`);
  ok = 0; err = 0; lat = [];
}, 10000);

Promise.all(Array.from({ length: Number(conc) }, trabajador)).then(() => { clearInterval(reporte); console.log("fin"); });

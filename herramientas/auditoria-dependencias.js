// Control de seguridad de dependencias del pipeline (paso "verificar").
//
// Uso: node auditoria-dependencias.js <npm-audit.json> <excepciones.json> <servicio>
//
// Falla (exit 1) si hay algún aviso de severidad alta o crítica que NO esté
// cubierto por una excepción vigente para ese paquete y ese servicio.
// Además falla si una excepción ya venció: el riesgo debe revisarse, no olvidarse.
// Fallo cerrado: si el informe de npm audit no se puede leer, el pipeline se detiene.
const fs = require("fs");

const [archivoAudit, archivoExcepciones, servicio] = process.argv.slice(2);
const GRAVES = ["high", "critical"];
const hoy = new Date().toISOString().slice(0, 10);

let audit;
try { audit = JSON.parse(fs.readFileSync(archivoAudit, "utf8")); }
catch (e) { console.error(`ERROR: no se pudo leer el informe de npm audit (${e.message}). Se detiene por seguridad.`); process.exit(1); }
if (audit.error || !audit.vulnerabilities) {
  console.error("ERROR: npm audit no devolvió resultados:", JSON.stringify(audit.error || audit).slice(0, 300));
  process.exit(1);
}
const { excepciones = [] } = JSON.parse(fs.readFileSync(archivoExcepciones, "utf8"));

// Cada vulnerabilidad lista en "via" los avisos que la causan (objeto) o el
// paquete por el que llega (texto). Los avisos reales están en los objetos.
const avisos = [];
for (const [paquete, v] of Object.entries(audit.vulnerabilities)) {
  for (const via of v.via) {
    if (typeof via !== "object") continue;
    avisos.push({ paquete, id: via.url.split("/").pop(), severidad: via.severity, titulo: via.title });
  }
}

const vencidas = [], aceptados = [], bloqueantes = [];
for (const a of avisos) {
  const exc = excepciones.find((e) => e.paquete === a.paquete && e.avisos.includes(a.id) && e.servicios.includes(servicio));
  if (exc && exc.vence < hoy) { vencidas.push({ ...a, vence: exc.vence }); continue; }
  if (exc) { aceptados.push({ ...a, vence: exc.vence }); continue; }
  if (GRAVES.includes(a.severidad)) bloqueantes.push(a);
}

if (aceptados.length) {
  console.log(`AVISO: ${aceptados.length} vulnerabilidad(es) con riesgo ACEPTADO (ver plataforma/cicd/excepciones-auditoria.json):`);
  for (const a of aceptados) console.log(`  - ${a.paquete} ${a.id} [${a.severidad}] vence ${a.vence}: ${a.titulo}`);
}
if (vencidas.length) {
  console.error(`ERROR: ${vencidas.length} excepción(es) VENCIDA(S). Actualiza la dependencia o renueva la excepción con una nueva revisión:`);
  for (const a of vencidas) console.error(`  - ${a.paquete} ${a.id} venció el ${a.vence}`);
}
if (bloqueantes.length) {
  console.error(`ERROR: ${bloqueantes.length} vulnerabilidad(es) alta(s) o crítica(s) SIN excepción:`);
  for (const a of bloqueantes) console.error(`  - ${a.paquete} ${a.id} [${a.severidad}]: ${a.titulo}`);
}
if (vencidas.length || bloqueantes.length) process.exit(1);
console.log(`Auditoría OK (${avisos.length} aviso(s) revisados; ninguno alto o crítico sin excepción vigente).`);

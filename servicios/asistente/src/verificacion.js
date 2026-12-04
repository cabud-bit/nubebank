// =====================================================================
//  Verificación de cifras: el modelo NO puede inventar montos
// =====================================================================
// La instrucción "nunca inventes cifras" es una PETICIÓN al modelo, no un
// control. Caso real: tras buscar a un cliente, el modelo respondió "Cuenta 1:
// $12.450,00, Cuenta 2: US$5.200,00" SIN llamar a ninguna herramienta (los
// resultados de turnos anteriores no viajan en la historia, y no tenía el
// número de cliente). Las cifras eran inventadas.
//
// Regla: cada monto que aparece en la respuesta debe estar, LITERALMENTE, en
// los resultados de herramientas de ESTE turno (o en lo que escribió el propio
// usuario en su pregunta). Funciona porque dinero() (herramientas.js) fija un
// formato único: "$63.017", "US$1.250,00". Si el modelo reformatea ("$63.017,00")
// también se rechaza: ese no es el dato del banco.

// "US$1.250,00", "$63.017", "$ 63.017", "-$10", "$5000", "$12.450,00"...
const MONTO = /(?:US\$|\$)\s?\d[\d.,]*/g;

// Quita espacios y la puntuación final de frase ("$63.017." / "$63.017,").
function normalizar(m) {
  return m.replace(/\s+/g, "").replace(/[.,]+$/, "");
}

function montos(texto) {
  return [...String(texto || "").matchAll(MONTO)].map((r) => normalizar(r[0]));
}

// evidencias: textos que cuentan como fuente válida (JSON de resultados de
// herramientas de este turno + la pregunta del usuario).
// Devuelve los montos de la respuesta que NO están respaldados.
function montosSinRespaldo(respuesta, evidencias) {
  const fuente = new Set(evidencias.flatMap(montos));
  return [...new Set(montos(respuesta))].filter((m) => !fuente.has(m));
}

module.exports = { montos, montosSinRespaldo };

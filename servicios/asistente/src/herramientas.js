// =====================================================================
//  Herramientas del asistente: lo ÚNICO que el modelo puede hacer
// =====================================================================
// El modelo (Qwen en Ollama) nunca ve una base de datos ni una credencial.
// Solo puede PEDIR que se ejecute una de estas funciones, con parámetros que
// aquí se validan. Cada función llama a la API del banco con el TOKEN DEL
// USUARIO: el resultado es exactamente lo que ese usuario podría ver en la web.
//
//   Valentina (cliente)  -> cuentas/transferencias SUYAS (las APIs filtran)
//   Eva (ejecutiva)      -> además buscar clientes, sus cuentas, auditoría
//
// Dos barreras, a propósito:
//   1. Aquí: a un cliente ni siquiera se le OFRECEN las herramientas de ejecutivo.
//   2. En cada API: aunque el modelo inventara una llamada, el servicio dueño
//      del dato decide con el token (403/404). Esta es la que de verdad protege.
//
// Solo LECTURA. Mover dinero desde una conversación exige confirmación humana
// en la pantalla del banco: queda fuera de este servicio.

const URL = {
  clientes: process.env.URL_CLIENTES || "http://clientes:8080",
  cuentas: process.env.URL_CUENTAS || "http://cuentas:8080",
  transferencias: process.env.URL_TRANSFERENCIAS || "http://transferencias:8080",
  auditoria: process.env.URL_AUDITORIA || "http://auditoria:8080",
};

// Validación estricta: el modelo escribe los argumentos y NO es de fiar
// (puede venir manipulado por el usuario o por datos inyectados).
const FORMATO = {
  cuenta: /^NB\d{10}$/,
  cliente: /^CLI-[0-9A-F]{8}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};
class ErrorArgumento extends Error {}
function exigir(valor, formato, nombre) {
  const v = String(valor ?? "").trim();
  if (!FORMATO[formato].test(v)) throw new ErrorArgumento(`${nombre} inválido: "${v.slice(0, 40)}"`);
  return v;
}

// Llamada a una API del banco CON EL TOKEN DEL USUARIO.
async function api(ctx, servicio, ruta) {
  const r = await fetch(URL[servicio] + ruta, {
    headers: { Authorization: "Bearer " + ctx.token, "X-Request-Id": ctx.requestId },
    signal: AbortSignal.timeout(5000),
  });
  const cuerpo = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(cuerpo.error || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return cuerpo;
}

// Montos YA ESCRITOS como los muestra el banco: el modelo los copia, no los
// formatea. (Primera versión: con el número crudo "36884.00" el modelo escribía
// "$36.884,00" o "$1.00 CLP". Un banco no deja la aritmética ni el formato de
// las cifras a un modelo de lenguaje.)
function dinero(monto, moneda) {
  const n = Number(monto);
  const [ent, dec] = Math.abs(n).toFixed(moneda === "CLP" ? 0 : 2).split(".");
  const miles = ent.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return (n < 0 ? "-" : "") + (moneda === "CLP" ? `$${miles}` : `US$${miles},${dec}`);
}
const dia = (f) => (f ? String(f).slice(0, 10) : null);

// Lo mínimo que el modelo necesita (minimizar datos: lo que no se envía no se filtra).
const cuenta = (c) => ({ numero: c.numeroCuenta, cliente: c.clienteId, tipo: c.tipo, saldo: dinero(c.saldo, c.moneda), estado: c.estado });
const mov = (moneda) => (m) => ({ fecha: dia(m.fecha), tipo: m.tipo, monto: dinero(m.monto, moneda), saldo: dinero(m.saldoResultante, moneda), descripcion: m.descripcion });
const transf = (t) => ({ id: t.id, fecha: dia(t.creada), origen: t.cuentaOrigen, destino: t.cuentaDestino, monto: dinero(t.monto, t.moneda), estado: t.estado, motivo: t.motivo, descripcion: t.descripcion });
const cliente = (c) => ({ numeroCliente: c.numeroCliente, nombre: `${c.nombre} ${c.apellido}`, segmento: c.segmento, estado: c.estado, email: c.email });

const HERRAMIENTAS = [
  {
    nombre: "mis_cuentas", roles: ["cliente", "ejecutivo"],
    descripcion: "Lista las cuentas visibles para el usuario (un ejecutivo ve las de mayor saldo del banco) con su saldo, moneda y estado.",
    parametros: {},
    ejecutar: async (ctx) => (await api(ctx, "cuentas", "/api/cuentas")).slice(0, 30).map(cuenta),
  },
  {
    nombre: "movimientos", roles: ["cliente", "ejecutivo"],
    descripcion: "Últimos movimientos (cartola) de una cuenta. Requiere el número de cuenta (NB + 10 dígitos).",
    parametros: {
      numero_cuenta: { type: "string", description: "Número de cuenta, p. ej. NB2321475829" },
      limite: { type: "integer", description: "Cuántos movimientos (1-20, por defecto 10)" },
    },
    requeridos: ["numero_cuenta"],
    ejecutar: async (ctx, a) => {
      const n = exigir(a.numero_cuenta, "cuenta", "numero_cuenta");
      const lim = Math.min(Math.max(Number(a.limite) || 10, 1), 20);
      const { moneda } = await api(ctx, "cuentas", `/api/cuentas/${n}`);   // 404 si no es suya
      return (await api(ctx, "cuentas", `/api/cuentas/${n}/movimientos`)).slice(0, lim).map(mov(moneda));
    },
  },
  {
    nombre: "transferencias", roles: ["cliente", "ejecutivo"],
    descripcion: "Últimas transferencias del usuario, opcionalmente solo las de una cuenta.",
    parametros: { numero_cuenta: { type: "string", description: "Opcional: filtrar por esta cuenta" } },
    ejecutar: async (ctx, a) => {
      const q = a.numero_cuenta ? "?cuenta=" + exigir(a.numero_cuenta, "cuenta", "numero_cuenta") : "";
      return (await api(ctx, "transferencias", "/api/transferencias" + q)).slice(0, 15).map(transf);
    },
  },
  {
    nombre: "detalle_transferencia", roles: ["cliente", "ejecutivo"],
    descripcion: "Detalle e historia de estados de una transferencia (por su id UUID).",
    parametros: { id: { type: "string", description: "Id de la transferencia (UUID)" } },
    requeridos: ["id"],
    ejecutar: async (ctx, a) => {
      const t = await api(ctx, "transferencias", "/api/transferencias/" + exigir(a.id, "uuid", "id"));
      return { ...transf(t), historia: (t.eventos || []).map((e) => ({ estado: e.estado, detalle: e.detalle, fecha: e.fecha })) };
    },
  },
  // ---- Solo ejecutivos ----
  {
    nombre: "buscar_clientes", roles: ["ejecutivo"],
    descripcion: "Busca clientes del banco por nombre, apellido, email, documento o número de cliente.",
    parametros: { texto: { type: "string", description: "Texto a buscar (mínimo 2 caracteres)" } },
    requeridos: ["texto"],
    ejecutar: async (ctx, a) => {
      const t = String(a.texto ?? "").trim().slice(0, 50);
      if (t.length < 2) throw new ErrorArgumento("texto demasiado corto");
      return (await api(ctx, "clientes", "/api/clientes?q=" + encodeURIComponent(t))).slice(0, 10).map(cliente);
    },
  },
  {
    nombre: "cuentas_de_cliente", roles: ["ejecutivo"],
    descripcion: "Cuentas de un cliente concreto (número de cliente CLI-XXXXXXXX).",
    parametros: { numero_cliente: { type: "string", description: "Número de cliente, p. ej. CLI-1A2B3C4D" } },
    requeridos: ["numero_cliente"],
    ejecutar: async (ctx, a) => {
      const c = exigir(a.numero_cliente, "cliente", "numero_cliente");
      return (await api(ctx, "cuentas", "/api/cuentas?clienteId=" + c)).map(cuenta);
    },
  },
  {
    nombre: "resumen_auditoria", roles: ["ejecutivo"],
    descripcion: "Resumen de la auditoría: transferencias por estado (completadas, rechazadas, reversadas...).",
    parametros: {},
    ejecutar: async (ctx) => {
      const r = await api(ctx, "auditoria", "/api/auditoria/resumen");
      return { porEstado: r.porEstado };
    },
  },
];

// Herramientas que se OFRECEN a este usuario (formato de Ollama).
function paraUsuario(roles) {
  return HERRAMIENTAS.filter((h) => h.roles.some((r) => roles.includes(r)));
}
function definiciones(lista) {
  return lista.map((h) => ({
    type: "function",
    function: {
      name: h.nombre,
      description: h.descripcion,
      parameters: { type: "object", properties: h.parametros, required: h.requeridos || [] },
    },
  }));
}

module.exports = { HERRAMIENTAS, paraUsuario, definiciones, ErrorArgumento, dinero };

// =====================================================================
//  PRUEBAS SINTÉTICAS: comprobar que el banco funciona, no solo que "está arriba"
// =====================================================================
// Un pod "Running" no garantiza que se pueda transferir dinero. Estas pruebas
// usan el banco COMO UN CLIENTE: por la URL pública (Route -> gateway -> ...),
// con TLS y con un usuario real del realm (sintetico.e2e, rol cliente).
//
//   plataforma -> réplicas, reinicios, GitOps, secretos, Kafka, alertas, backup
//   salud      -> cada servicio responde y sus dependencias (BD, Kafka, IA)
//   seguridad  -> lo que NO debe poder hacerse, no se puede (401/403/404)
//   e2e        -> transferencia real de $1 entre las cuentas sintéticas, que
//                 viaja por la saga y Kafka hasta Notificaciones, y se DEVUELVE
//
// Cada paso lleva su X-Request-Id (consola-...): con "Rastrear" se ve su
// recorrido por todos los servicios.
//
// Reglas del cliente sintético: solo opera entre SUS dos cuentas, el saldo neto
// de cada ejecución es 0 y sus movimientos llevan la descripción "Prueba
// sintética" (fáciles de excluir en informes de negocio).

const crypto = require("node:crypto");
const c = require("./cluster");
const estado = require("./estado");

const URL_PUBLICA = (process.env.URL_PUBLICA || "").replace(/\/$/, "");
const SINT = {
  usuario: process.env.SINTETICO_USUARIO || "sintetico.e2e",
  password: process.env.SINTETICO_PASSWORD || "",
  cliente: process.env.SINTETICO_CLIENTE || "",
  cuentaA: process.env.SINTETICO_CUENTA_A || "",
  cuentaB: process.env.SINTETICO_CUENTA_B || "",
};

class Aviso extends Error {}                 // no rompe el banco, pero hay que mirarlo
const avisar = (msg) => { throw new Aviso(msg); };
const exigir = (cond, msg) => { if (!cond) throw new Error(msg); };
const dormir = (ms) => new Promise((ok) => setTimeout(ok, ms));
const centavos = (s) => Math.round(Number(s) * 100);

// ¿El selector de una NetworkPolicy elige un pod con estas etiquetas?
function selecciona(sel = {}, etiquetas) {
  const okLabels = Object.entries(sel.matchLabels || {}).every(([k, v]) => etiquetas[k] === v);
  const okExpr = (sel.matchExpressions || []).every(({ key, operator, values = [] }) => ({
    In: () => values.includes(etiquetas[key]),
    NotIn: () => !values.includes(etiquetas[key]),
    Exists: () => key in etiquetas,
    DoesNotExist: () => !(key in etiquetas),
  }[operator] || (() => false))());
  return okLabels && okExpr;
}

// ---------- HTTP contra el banco, por la URL pública ----------
async function banco(metodo, ruta, { token, body, cabeceras = {}, redirect = "follow", base = URL_PUBLICA } = {}) {
  const requestId = `consola-${crypto.randomUUID()}`;
  const inicio = Date.now();
  const r = await fetch(base + ruta, {
    method: metodo,
    redirect,
    headers: {
      "X-Request-Id": requestId,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...cabeceras,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const texto = await r.text();
  let datos = null;
  try { datos = JSON.parse(texto); } catch { datos = texto.slice(0, 300); }
  // El gateway devuelve SU id (el que viaja por los servicios): ese es el rastreable.
  return { status: r.status, datos, requestId: r.headers.get("x-request-id") || requestId, ms: Date.now() - inicio, location: r.headers.get("location") };
}

async function tokenSintetico() {
  exigir(SINT.password, "Falta la contraseña del cliente sintético (Secret consola-sintetico, desde Vault)");
  const r = await fetch(`${URL_PUBLICA}/auth/realms/nubebank/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "pruebas-cli", username: SINT.usuario, password: SINT.password }),
    signal: AbortSignal.timeout(10000),
  });
  const d = await r.json().catch(() => ({}));
  exigir(r.ok && d.access_token, `Keycloak no emitió token para ${SINT.usuario} (HTTP ${r.status}${d.error ? ": " + d.error : ""})`);
  return d.access_token;
}

// ---------- Ejecutor ----------
// Cada paso: { nombre, resultado: ok | aviso | fallo, detalle, ms, requestId }
function nuevaEjecucion(bateria, usuario) {
  const ej = { id: crypto.randomUUID(), bateria: bateria.id, nombre: bateria.nombre, usuario, inicio: new Date().toISOString(), pasos: [] };
  ej.paso = async (nombre, fn) => {
    const t0 = Date.now();
    const p = { nombre };
    try {
      const r = (await fn()) || {};
      Object.assign(p, { resultado: "ok", detalle: r.detalle || "", requestId: r.requestId });
    } catch (err) {
      p.resultado = err instanceof Aviso ? "aviso" : "fallo";
      p.detalle = err.message;
      if (err.requestId) p.requestId = err.requestId;
    }
    p.ms = Date.now() - t0;
    ej.pasos.push(p);
    return p.resultado;
  };
  return ej;
}
// Error con el id de la petición que falló (para enlazar "Rastrear").
const fallo = (msg, resp) => Object.assign(new Error(msg), { requestId: resp?.requestId });
const esperado = (resp, codigos, que) => {
  if (!codigos.includes(resp.status)) {
    const det = typeof resp.datos === "object" && resp.datos?.error ? ` (${resp.datos.error})` : "";
    throw fallo(`${que}: HTTP ${resp.status}${det}, se esperaba ${codigos.join(" o ")}`, resp);
  }
  return resp;
};

// =====================================================================
//  Baterías
// =====================================================================
const BATERIAS = [
  {
    id: "plataforma",
    nombre: "Plataforma",
    descripcion: "Réplicas listas, reinicios, Argo CD, secretos de Vault, Kafka, Prometheus, alertas y backup.",
    async ejecutar(ej) {
      const comps = await Promise.all(estado.CATALOGO.map(estado.estadoComponente));
      for (const comp of comps) {
        await ej.paso(`${comp.nombre}: réplicas listas`, async () => {
          if (comp.estado === "caido" || comp.estado === "desconocido") throw new Error(comp.detalle);
          if (comp.listas < comp.deseadas) throw new Error(comp.detalle);
          if (comp.estado === "degradado") avisar(comp.detalle);
          return { detalle: comp.detalle };
        });
      }
      await ej.paso("Argo CD: lo desplegado coincide con Git", async () => {
        const apps = await estado.gitops();
        const mal = apps.filter((a) => a.sync !== "Synced" || a.salud !== "Healthy");
        if (!mal.length) return { detalle: `${apps.length} aplicaciones Synced/Healthy` };
        const txt = mal.map((a) => `${a.nombre}: ${a.sync}/${a.salud}` +
          (a.problemas.length ? ` [${a.problemas.slice(0, 3).map((p) => `${p.tipo} ${p.nombre}: ${p.salud || p.sync}${p.mensaje ? " - " + p.mensaje : ""}`).join("; ")}]` : "")).join(" · ");
        if (mal.some((a) => a.salud === "Missing" || a.salud === "Unknown")) throw new Error(txt);
        avisar(txt);
      });
      await ej.paso("Secretos: External Secrets sincronizados desde Vault", async () => {
        const mal = [];
        let total = 0;
        for (const ns of ["nubebank-dev", "nubebank-iam", "nubebank-eventos", "nubebank-operacion"]) {
          const xs = await c.lista(`/apis/external-secrets.io/v1/namespaces/${ns}/externalsecrets`);
          total += xs.length;
          for (const x of xs) {
            const listo = (x.status?.conditions || []).find((k) => k.type === "Ready");
            if (listo?.status !== "True") mal.push(`${ns}/${x.metadata.name}: ${listo?.message || "sin estado"}`);
          }
        }
        exigir(!mal.length, mal.join(" · "));
        return { detalle: `${total} ExternalSecrets listos` };
      });
      await ej.paso("Kafka: clúster listo y consumidores al día", async () => {
        const k = await c.k8s("/apis/kafka.strimzi.io/v1/namespaces/nubebank-eventos/kafkas/nubebank");
        const listo = (k.status?.conditions || []).find((x) => x.type === "Ready");
        exigir(listo?.status === "True", `Kafka no está Ready: ${listo?.message || "sin estado"}`);
        const lag = await estado.retrasoKafka();
        const atrasados = Object.entries(lag).filter(([, v]) => v > 100);
        const txt = Object.entries(lag).map(([g, v]) => `${g}: ${v}`).join(", ") || "sin datos de consumidores";
        if (atrasados.length) avisar(`Consumidores atrasados (>100 mensajes): ${txt}`);
        return { detalle: `Ready · pendientes por grupo: ${txt}` };
      });
      await ej.paso("Prometheus recoge las métricas de todos los servicios", async () => {
        const up = await c.promql("nubebank-dev", "up");
        const caidos = up.filter((s) => s.value[1] !== "1").map((s) => `${s.metric.job}/${s.metric.pod}`);
        exigir(up.length > 0, "Prometheus no tiene ningún objetivo de nubebank-dev");
        exigir(!caidos.length, `Objetivos sin responder: ${caidos.join(", ")}`);
        return { detalle: `${up.length} objetivos respondiendo` };
      });
      await ej.paso("Alertas: ninguna disparada", async () => {
        // Fuera las alertas que nacen de las propias baterías: si no, «plataforma» falla porque
        // la alerta está activa, y la alerta sigue activa porque «plataforma» falla (bucle).
        const PROPIAS = ["NubeBankPruebaSinteticaFallando", "NubeBankConsolaSinDatos"];
        const reglas = (await estado.alertas()).filter((r) => !PROPIAS.includes(r.nombre));
        const activas = reglas.filter((r) => r.estado === "firing");
        const pendientes = reglas.filter((r) => r.estado === "pending");
        if (activas.some((r) => r.severidad === "critical")) throw new Error(`Críticas: ${activas.map((r) => r.nombre).join(", ")}`);
        if (activas.length) avisar(`Disparadas: ${activas.map((r) => r.nombre).join(", ")}`);
        if (pendientes.length) avisar(`A punto de dispararse: ${pendientes.map((r) => r.nombre).join(", ")}`);
        return { detalle: `${reglas.length} reglas evaluándose, ninguna activa` };
      });
      await ej.paso("Backup lógico de cuentas: última ejecución correcta < 26 h", async () => {
        const cj = await c.k8s("/apis/batch/v1/namespaces/nubebank-dev/cronjobs/backup-cuentas");
        const ultimo = cj.status?.lastSuccessfulTime;
        exigir(ultimo, "backup-cuentas nunca terminó bien");
        const horas = (Date.now() - new Date(ultimo)) / 3600000;
        if (horas > 26) avisar(`Último backup correcto hace ${horas.toFixed(1)} h (${ultimo})`);
        return { detalle: `Último correcto hace ${horas.toFixed(1)} h` };
      });
    },
  },
  {
    id: "salud",
    nombre: "Salud funcional",
    descripcion: "Cada servicio responde por la URL pública, con sus dependencias (bases de datos, Kafka, Keycloak, IA).",
    async ejecutar(ej) {
      await ej.paso("Gateway responde (Route -> gateway)", async () => {
        const r = esperado(await banco("GET", "/gateway/salud"), [200], "gateway");
        return { detalle: `${r.ms} ms`, requestId: r.requestId };
      });
      await ej.paso("Keycloak publica el realm nubebank (OIDC)", async () => {
        const r = esperado(await banco("GET", "/auth/realms/nubebank/.well-known/openid-configuration"), [200], "discovery");
        exigir(r.datos?.issuer === process.env.OIDC_ISSUER, `issuer inesperado: ${r.datos?.issuer}`);
        return { detalle: `issuer correcto · ${r.ms} ms` };
      });
      await ej.paso("Transferencias: conectado a Kafka y outbox al día", async () => {
        const r = esperado(await banco("GET", "/api/transferencias/info"), [200], "transferencias/info");
        exigir(r.datos.kafka?.conectado, `sin conexión a Kafka: ${r.datos.kafka?.ultimoError || "?"}`);
        if (r.datos.kafka.eventosEnOutbox > 50) avisar(`${r.datos.kafka.eventosEnOutbox} eventos sin publicar en la outbox`);
        return { detalle: `v${r.datos.version} · outbox ${r.datos.kafka.eventosEnOutbox} · ${r.ms} ms`, requestId: r.requestId };
      });
      for (const s of ["auditoria", "notificaciones"]) {
        await ej.paso(`${s[0].toUpperCase() + s.slice(1)}: consumiendo de Kafka`, async () => {
          const r = esperado(await banco("GET", `/api/${s}/info`), [200], `${s}/info`);
          exigir(r.datos.conectado, "no está conectado a Kafka");
          return { detalle: `v${r.datos.version} · grupo ${r.datos.grupo} · ${r.ms} ms`, requestId: r.requestId };
        });
      }
      await ej.paso("Asistente: modelo de IA disponible", async () => {
        const r = esperado(await banco("GET", "/api/asistente/info"), [200], "asistente/info");
        if (r.datos.ollama !== "disponible") avisar(`Ollama: ${r.datos.ollama} (el resto del banco no depende de él)`);
        return { detalle: `${r.datos.modelo} · ${r.ms} ms`, requestId: r.requestId };
      });
      let token;
      const ok = await ej.paso(`Login del cliente sintético (${SINT.usuario})`, async () => {
        const t0 = Date.now(); token = await tokenSintetico();
        return { detalle: `token emitido en ${Date.now() - t0} ms` };
      });
      if (ok === "fallo") return;
      await ej.paso("Cuentas + PostgreSQL: lista las cuentas del cliente", async () => {
        const r = esperado(await banco("GET", "/api/cuentas", { token }), [200], "GET /api/cuentas");
        exigir(Array.isArray(r.datos), "respuesta inesperada");
        if (SINT.cuentaA) exigir(r.datos.some((x) => x.numeroCuenta === SINT.cuentaA), `no aparece la cuenta sintética ${SINT.cuentaA}`);
        return { detalle: `${r.datos.length} cuentas · ${r.ms} ms`, requestId: r.requestId };
      });
      await ej.paso("Clientes + MongoDB: ficha del cliente", async () => {
        if (!SINT.cliente) avisar("Cliente sintético sin preparar (instalar.sh, fase consola)");
        const r = esperado(await banco("GET", `/api/clientes/${SINT.cliente}`, { token }), [200], "GET /api/clientes/:id");
        return { detalle: `${r.datos.numeroCliente} · ${r.ms} ms`, requestId: r.requestId };
      });
      await ej.paso("Transferencias + PostgreSQL: historial", async () => {
        const r = esperado(await banco("GET", "/api/transferencias?limite=5", { token }), [200], "GET /api/transferencias");
        return { detalle: `${Array.isArray(r.datos) ? r.datos.length : "?"} recientes · ${r.ms} ms`, requestId: r.requestId };
      });
    },
  },
  {
    id: "seguridad",
    nombre: "Seguridad",
    descripcion: "Lo que NO debe poder hacerse no se puede: sin token, token falso, cliente pidiendo datos de otros, rutas internas.",
    async ejecutar(ej) {
      await ej.paso("Sin token -> 401", async () => {
        const r = esperado(await banco("GET", "/api/cuentas"), [401], "sin token");
        return { detalle: "rechazado", requestId: r.requestId };
      });
      await ej.paso("Token falsificado -> 401", async () => {
        // Firma inventada: el servicio debe validarla contra las claves de Keycloak.
        const falso = ["eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9", Buffer.from(JSON.stringify({ sub: "x", realm_access: { roles: ["ejecutivo"] }, aud: "nubebank-api", exp: 4102444800 })).toString("base64url"), "firmafalsa"].join(".");
        const r = esperado(await banco("GET", "/api/clientes", { token: falso }), [401], "token falso con rol ejecutivo");
        return { detalle: "firma no válida detectada", requestId: r.requestId };
      });
      let token;
      if ((await ej.paso("Login del cliente sintético", async () => { token = await tokenSintetico(); })) === "fallo") return;
      await ej.paso("Cliente no lista a todos los clientes -> 403", async () => {
        const r = esperado(await banco("GET", "/api/clientes", { token }), [403], "GET /api/clientes como cliente");
        return { detalle: "solo ejecutivos", requestId: r.requestId };
      });
      await ej.paso("Cliente no ve cuentas de otro (clienteId ignorado)", async () => {
        const r = esperado(await banco("GET", "/api/cuentas?clienteId=CLI-00000000", { token }), [200], "GET /api/cuentas?clienteId=otro");
        const ajenas = (r.datos || []).filter((x) => SINT.cliente && x.clienteId !== SINT.cliente);
        exigir(!ajenas.length, `devolvió ${ajenas.length} cuentas de otro cliente`);
        return { detalle: `solo devuelve las propias (${(r.datos || []).length})`, requestId: r.requestId };
      });
      await ej.paso("Cliente no puede depositar dinero -> 403", async () => {
        exigir(SINT.cuentaA, "Cuenta sintética sin preparar");
        // Clave fija: si algún día esto pasara, sería un único depósito de $1.
        const r = esperado(await banco("POST", `/api/cuentas/${SINT.cuentaA}/depositos`, { token, body: { monto: "1" }, cabeceras: { "Idempotency-Key": "consola-seguridad-deposito" } }), [403], "depósito como cliente");
        return { detalle: "solo caja (ejecutivo) y servicios", requestId: r.requestId };
      });
      for (const [ruta, codigo, que] of [
        ["/api/auditoria", 403, "Auditoría solo para ejecutivos"],
        ["/api/notificaciones", 403, "Notificaciones solo para ejecutivos"],
      ]) {
        await ej.paso(`${que} -> ${codigo}`, async () => {
          const r = esperado(await banco("GET", ruta, { token }), [codigo], ruta);
          return { detalle: "rechazado", requestId: r.requestId };
        });
      }
      for (const [ruta, codigo, que] of [
        ["/metrics", 404, "Métricas no expuestas a Internet"],
        ["/auth/admin/master/console/", 403, "Administración de Keycloak no expuesta"],
        ["/auth/realms/operaciones/.well-known/openid-configuration", 404, "Realm del personal no accesible por la web del banco"],
      ]) {
        await ej.paso(`${que} -> ${codigo}`, async () => {
          const r = esperado(await banco("GET", ruta), [codigo], ruta);
          return { detalle: "bloqueado en el gateway", requestId: r.requestId };
        });
      }
      await ej.paso("HTTP sin cifrar redirige a HTTPS", async () => {
        const r = await banco("GET", "/gateway/salud", { base: URL_PUBLICA.replace(/^https:/, "http:"), redirect: "manual" });
        exigir([301, 302, 308].includes(r.status) && (r.location || "").startsWith("https://"), `HTTP ${r.status} (location: ${r.location || "-"})`);
        return { detalle: `${r.status} -> https` };
      });
      await ej.paso("Mesh: mTLS STRICT y autorización por identidad", async () => {
        const pa = await c.lista("/apis/security.istio.io/v1/namespaces/nubebank-dev/peerauthentications");
        exigir(pa.some((p) => p.spec?.mtls?.mode === "STRICT" && !p.spec?.selector), "no hay PeerAuthentication STRICT para todo el proyecto");
        const ap = await c.lista("/apis/security.istio.io/v1/namespaces/nubebank-dev/authorizationpolicies");
        exigir(ap.some((p) => p.metadata.name === "permitir-nada"), "falta la AuthorizationPolicy permitir-nada (denegar por defecto)");
        return { detalle: `${ap.length} AuthorizationPolicies` };
      });
      await ej.paso("Red: ningún pod del banco acepta tráfico sin una regla", async () => {
        // Un pod queda AISLADO (solo entra lo permitido) en cuanto alguna NetworkPolicy
        // de entrada lo selecciona. Se comprueba pod a pod: en nubebank-eventos no hay
        // "denegar todo" general, pero Strimzi aísla cada uno de sus pods.
        const abiertos = [];
        let total = 0;
        for (const ns of ["nubebank-dev", "nubebank-iam", "nubebank-eventos", "nubebank-operacion"]) {
          const [nps, ps] = await Promise.all([
            c.lista(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`),
            c.lista(`/api/v1/namespaces/${ns}/pods`),
          ]);
          const entrada = nps.filter((n) => (n.spec?.policyTypes || ["Ingress"]).includes("Ingress"));
          for (const p of ps.filter((x) => x.status?.phase === "Running")) {
            total++;
            if (!entrada.some((n) => selecciona(n.spec?.podSelector, p.metadata.labels || {}))) abiertos.push(`${ns}/${p.metadata.name}`);
          }
        }
        exigir(!abiertos.length, `pods sin ninguna NetworkPolicy de entrada: ${abiertos.join(", ")}`);
        return { detalle: `${total} pods aislados en 4 proyectos` };
      });
    },
  },
  {
    id: "e2e",
    nombre: "Extremo a extremo",
    descripcion: "Transferencia real de $1 entre las dos cuentas del cliente sintético: saga, saldos, evento en Kafka hasta Notificaciones, y devolución.",
    async ejecutar(ej) {
      if (!SINT.cuentaA || !SINT.cuentaB) {
        await ej.paso("Cliente sintético preparado", async () => { throw new Error("Faltan las cuentas sintéticas (ConfigMap consola-sintetico: instalar.sh, fase consola)"); });
        return;
      }
      let token, saldoA, saldoB, notifAntes;
      if ((await ej.paso("Login del cliente sintético", async () => { token = await tokenSintetico(); })) === "fallo") return;
      const saldos = async () => {
        const [a, b] = await Promise.all([banco("GET", `/api/cuentas/${SINT.cuentaA}`, { token }), banco("GET", `/api/cuentas/${SINT.cuentaB}`, { token })]);
        esperado(a, [200], `cuenta ${SINT.cuentaA}`); esperado(b, [200], `cuenta ${SINT.cuentaB}`);
        return [centavos(a.datos.saldo), centavos(b.datos.saldo)];
      };
      if ((await ej.paso("Saldos iniciales", async () => {
        [saldoA, saldoB] = await saldos();
        exigir(saldoA >= 100, `saldo insuficiente en ${SINT.cuentaA} (${saldoA / 100})`);
        return { detalle: `A ${SINT.cuentaA}: $${saldoA / 100} · B ${SINT.cuentaB}: $${saldoB / 100}` };
      })) === "fallo") return;
      const procesadas = (d) => (d.enviadas || 0) + (d.eventosIgnorados || 0) + (d.duplicadosIgnorados || 0);
      await ej.paso("Notificaciones: contador antes", async () => {
        const r = esperado(await banco("GET", "/api/notificaciones/info"), [200], "notificaciones/info");
        notifAntes = { pod: r.datos.pod, n: procesadas(r.datos) };
        return { detalle: `${notifAntes.n} eventos procesados (pod ${r.datos.pod})` };
      });

      // Transferir y esperar a que la saga termine.
      const transferir = async (origen, destino, que) => {
        const r = await banco("POST", "/api/transferencias", {
          token, cabeceras: { "Idempotency-Key": `consola-${crypto.randomUUID()}` },
          body: { cuentaOrigen: origen, cuentaDestino: destino, monto: "1", descripcion: `Prueba sintética (consola de operación): ${que}` },
        });
        esperado(r, [200, 201, 202, 422], `POST /api/transferencias (${que})`);
        let t = r.datos;
        const limite = Date.now() + 20000;
        while (!["COMPLETADA", "RECHAZADA", "REVERSADA"].includes(t.estado) && Date.now() < limite) {
          await dormir(500);
          t = esperado(await banco("GET", `/api/transferencias/${t.id}`, { token }), [200], "GET transferencia").datos;
        }
        const recorrido = (t.eventos || []).map((e) => e.estado).join(" → ");
        if (t.estado !== "COMPLETADA") throw fallo(`terminó en ${t.estado || "?"}${t.motivo ? " (" + t.motivo + ")" : ""} · ${recorrido}`, r);
        return { detalle: `${t.id.slice(0, 8)} · ${recorrido || t.estado}`, requestId: r.requestId };
      };
      if ((await ej.paso("Transferencia de $1 A → B (saga completa)", () => transferir(SINT.cuentaA, SINT.cuentaB, "ida"))) === "fallo") return;
      await ej.paso("Saldos: A −$1, B +$1", async () => {
        const [a, b] = await saldos();
        exigir(a === saldoA - 100 && b === saldoB + 100, `A ${saldoA / 100}→${a / 100}, B ${saldoB / 100}→${b / 100}`);
        return { detalle: `A $${a / 100} · B $${b / 100}` };
      });
      await ej.paso("Evento por Kafka hasta Notificaciones", async () => {
        const limite = Date.now() + 20000;
        let d;
        while (Date.now() < limite) {
          d = (await banco("GET", "/api/notificaciones/info")).datos;
          if (d.pod === notifAntes.pod && procesadas(d) > notifAntes.n) {
            return { detalle: `${procesadas(d) - notifAntes.n} eventos nuevos procesados` };
          }
          await dormir(1000);
        }
        if (d && d.pod !== notifAntes.pod) avisar(`respondió otro pod (${d.pod}): no se puede comparar el contador`);
        throw new Error("Notificaciones no recibió el evento en 20 s (¿Kafka u outbox atascados?)");
      });
      await ej.paso("Devolución de $1 B → A", () => transferir(SINT.cuentaB, SINT.cuentaA, "devolución"));
      await ej.paso("Saldos finales = iniciales (neto 0)", async () => {
        const [a, b] = await saldos();
        exigir(a === saldoA && b === saldoB, `A ${saldoA / 100}→${a / 100}, B ${saldoB / 100}→${b / 100}`);
        return { detalle: "sin diferencias" };
      });
    },
  },
];
const bateriaPorId = Object.fromEntries(BATERIAS.map((b) => [b.id, b]));

// Una ejecución a la vez por batería (dos e2e simultáneos se pisarían los saldos).
const enCurso = new Set();

async function ejecutar(id, usuario) {
  const b = bateriaPorId[id];
  if (!b) return null;
  if (enCurso.has(id)) { const e = new Error("Esa batería ya se está ejecutando"); e.status = 409; throw e; }
  enCurso.add(id);
  const ej = nuevaEjecucion(b, usuario);
  const t0 = Date.now();
  try {
    await b.ejecutar(ej);
  } catch (err) {
    ej.pasos.push({ nombre: "Error inesperado de la batería", resultado: "fallo", detalle: err.message, ms: 0 });
  } finally {
    enCurso.delete(id);
  }
  delete ej.paso;
  ej.ms = Date.now() - t0;
  ej.fin = new Date().toISOString();
  ej.resultado = ej.pasos.some((p) => p.resultado === "fallo") ? "fallo" : ej.pasos.some((p) => p.resultado === "aviso") ? "aviso" : "ok";
  ej.resumen = { ok: ej.pasos.filter((p) => p.resultado === "ok").length, avisos: ej.pasos.filter((p) => p.resultado === "aviso").length, fallos: ej.pasos.filter((p) => p.resultado === "fallo").length };
  return ej;
}

const catalogo = () => BATERIAS.map(({ id, nombre, descripcion }) => ({ id, nombre, descripcion }));

module.exports = { ejecutar, catalogo, bateriaPorId, preparado: () => Boolean(SINT.password && SINT.cuentaA && SINT.cuentaB) };

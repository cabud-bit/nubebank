// =====================================================================
//  Autenticación y autorización (OIDC / JWT) - común a los servicios
// =====================================================================
// (Copiado igual en cada servicio. En un banco real sería una librería
//  interna versionada, p. ej. un paquete npm privado "@nubebank/auth".)
//
// AUTENTICACIÓN = ¿quién eres?  -> verificar el token JWT emitido por Keycloak:
//   - firma válida (con las claves públicas JWKS de Keycloak)
//   - emisor (iss) = nuestro Keycloak
//   - audiencia (aud) = "nubebank-api" (token emitido PARA nuestra API)
//   - no expirado (exp)
// AUTORIZACIÓN = ¿qué puedes hacer? -> roles del token + reglas de negocio
//   (p. ej. "un cliente solo ve SUS cuentas") que aplica cada ruta.
//
// "Zero trust": cada servicio verifica el token por sí mismo, aunque la
// petición venga "de dentro". Estar en la red interna no da permisos.

const { createRemoteJWKSet, jwtVerify } = require("jose");

// El emisor depende del dominio de CADA clúster: llega en OIDC_ISSUER desde el
// ConfigMap nubebank-entorno (lo crea herramientas/instalar.sh). Sin valor por
// defecto a propósito: mejor no arrancar que aceptar tokens de otro emisor.
if (!process.env.OIDC_ISSUER) throw new Error("Falta OIDC_ISSUER (ConfigMap nubebank-entorno)");

const cfg = {
  issuer: process.env.OIDC_ISSUER,
  // La consola vive FUERA de nubebank-dev y del mesh (nubebank-operacion): no tiene
  // camino interno a Keycloak (sus NetworkPolicies no la dejan pasar). Usa la URL
  // pública, igual que un cliente, con la CA del clúster (NODE_EXTRA_CA_CERTS).
  interno: process.env.OIDC_INTERNO || process.env.OIDC_ISSUER,
  audiencia: process.env.OIDC_AUDIENCIA || "nubebank-api",
  clientId: process.env.OIDC_CLIENT_ID || "",
  clientSecret: process.env.OIDC_CLIENT_SECRET || "",
};

// Las claves públicas se descargan una vez y se cachean; jose las refresca
// solo si llega un token firmado con una clave nueva (rotación de claves).
const jwks = createRemoteJWKSet(new URL(`${cfg.interno}/protocol/openid-connect/certs`), {
  timeoutDuration: 3000,
  cooldownDuration: 30000,
});

// Middleware: exige un token válido y deja los datos del usuario en req.usuario.
async function autenticar(req, res, next) {
  const m = (req.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) {
    return res.status(401).set("WWW-Authenticate", 'Bearer realm="nubebank"').json({ error: "Falta el token de acceso" });
  }
  try {
    const { payload } = await jwtVerify(m[1], jwks, { issuer: cfg.issuer, audience: cfg.audiencia });
    req.usuario = {
      sub: payload.sub,
      nombre: payload.preferred_username,
      roles: payload.realm_access?.roles || [],
      numeroCliente: payload.numeroCliente || null,
      clientId: payload.azp,
    };
    next();
  } catch (err) {
    res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: "Token inválido o expirado" });
  }
}

const tieneRol = (req, ...roles) => roles.some((r) => req.usuario?.roles.includes(r));

// Middleware: exige al menos uno de los roles indicados.
const exigirRol = (...roles) => (req, res, next) =>
  tieneRol(req, ...roles) ? next() : res.status(403).json({ error: "No tienes permiso para esta operación" });

// ---------- Token de SERVICIO (client credentials) ----------
// Cuando este servicio llama a otro, se identifica como SÍ MISMO (no como el
// usuario): "soy svc-transferencias". Se cachea hasta poco antes de expirar.
let cacheToken = null;
async function tokenDeServicio() {
  if (cacheToken && cacheToken.expira > Date.now() + 30000) return cacheToken.token;
  if (!cfg.clientId || !cfg.clientSecret) throw new Error("Este servicio no tiene credenciales OIDC configuradas");
  const r = await fetch(`${cfg.interno}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: cfg.clientId, client_secret: cfg.clientSecret }),
    signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) throw new Error(`Keycloak rechazó las credenciales del servicio (HTTP ${r.status})`);
  const d = await r.json();
  cacheToken = { token: d.access_token, expira: Date.now() + d.expires_in * 1000 };
  return cacheToken.token;
}

module.exports = { autenticar, exigirRol, tieneRol, tokenDeServicio };

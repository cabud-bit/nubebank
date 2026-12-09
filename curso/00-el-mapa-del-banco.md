# Turno 00 · El mapa del banco

[← Mapa del curso](README.md) · Duración: ~80 min · Piezas: gateway, los 6 servicios, consola de operación → *Rastrear*

---

## 🚨 Incidente

> **Ticket NB-0100 · Prioridad media · Canal: llamada al centro de contacto**
> *"Soy Valentina Rojas. Ayer, como a las 15:47, le transferí $25.000 a Matías desde el
> celular, en el tren. La pantalla se quedó en 'Procesando…' y después me salió un error.
> Lo intenté otra vez y esa sí salió bien. Pero hoy me faltan $50.000. **La primera
> transferencia desapareció de la app, pero mi dinero también.**"*

Es tu primer día. No conoces el código y el banco tiene once piezas corriendo en
`nubebank-dev`, más otros seis proyectos. Para contestar a Valentina antes de que termine
el turno necesitas dos cosas: **un mapa** (qué piezas hay y quién habla con quién) y
**un hilo** del que tirar (cómo seguir *una* petición concreta a través de todas ellas).

## 🎯 Al terminar sabrás

- Qué es un **microservicio** y qué gana y qué pierde NubeBank al estar partido en seis.
- Para qué sirve un **API gateway** y qué hace el de NubeBank antes de que tu petición
  llegue a ningún servicio.
- Qué es un **id de correlación** (`X-Request-Id`), cómo viaja por llamadas HTTP **y** por
  Kafka, y cómo reconstruir con él el recorrido de una transferencia.
- Distinguir dos rastros: el de los **logs** (rápido y efímero) y el de los **datos**
  (lento y duradero). Y saber cuándo usar cada uno.

---

## 🧠 La idea

### 1. Un banco partido en seis: el microservicio

Imagina una sucursal donde **una sola persona** abre cuentas, mueve dinero, guarda los
registros y manda los avisos. Funciona hasta que esa persona se enferma: entonces cierra
la sucursal entera. Ahora imagina **seis ventanillas**, cada una con su especialidad y
**su propio archivador**: si una cierra, las otras siguen atendiendo.

Eso es un **microservicio**: un programa pequeño, con **una responsabilidad**, **sus
propios datos** (nadie más toca su base de datos) y que se despliega por separado.

| Servicio | Responsabilidad | Sus datos | Habla con |
|---|---|---|---|
| `clientes` | Quién es cada cliente | `mongodb-clientes` | nadie |
| `cuentas` | Cuentas y saldos: **la fuente de verdad del dinero** | `postgresql-cuentas` | `clientes` (al abrir una cuenta) |
| `transferencias` | Orquesta el envío de dinero (saga) y sirve el portal web | `postgresql-transferencias` | `cuentas` por HTTP, Kafka (publica) |
| `auditoria` | Registro inmutable de todo lo que pasa con el dinero | `postgresql-auditoria` | Kafka (escucha) |
| `notificaciones` | Avisos al cliente ("Recibiste $1…") | en memoria | Kafka (escucha) |
| `asistente` | IA que responde preguntas con los datos del propio cliente | ninguno | las APIs, con el token del usuario |

Lo que **ganas**: cada pieza se despliega, escala y falla por separado. Lo que **pagas**:
una transferencia ya no es una función que llama a otra dentro del mismo proceso. Ahora
son **peticiones por la red** entre procesos distintos, cada uno con sus logs. Cuando algo
sale mal, la pregunta *"¿dónde se rompió?"* tiene seis respuestas posibles. Este turno va
de ese precio.

### 2. El mapa

```mermaid
flowchart LR
    U["👩 Valentina<br/>(navegador / app)"] -->|HTTPS| R["Router de OpenShift<br/>Route api-nubebank-dev"]
    R --> G["🚪 gateway<br/>nginx · 2 réplicas"]
    G -->|/api/clientes| CL["clientes"]
    G -->|/api/cuentas| CU["cuentas"]
    G -->|"/api/transferencias<br/>y el portal /"| TR["transferencias"]
    G -->|/api/auditoria| AU["auditoria"]
    G -->|/api/asistente| AS["asistente"]
    G -->|"/auth"| KC["🔑 Keycloak<br/>nubebank-iam"]
    G -->|"/operaciones"| CO["🩺 consola<br/>nubebank-operacion"]
    TR -->|"HTTP + token de servicio"| CU
    CU -.->|al abrir cuenta| CL
    TR -->|"eventos (outbox)"| K[("📨 Kafka<br/>nubebank-eventos")]
    K --> AU
    K --> NO["notificaciones"]
    AS -.->|con el JWT del usuario| CU
    AS -.-> TR
    AS -->|modelo| OL["Ollama<br/>(tu PC)"]
    CL --- DB1[("mongodb-clientes")]
    CU --- DB2[("postgresql-cuentas")]
    TR --- DB3[("postgresql-transferencias")]
    AU --- DB4[("postgresql-auditoria")]
```

Fíjate en tres cosas, porque vuelven en todo el curso:

1. **Solo hay una puerta.** Desde fuera, todo entra por **una** Route (`api`) y **un**
   servicio: el gateway. Ningún microservicio tiene Route propia. (Antes `clientes` y
   `cuentas` la tenían; se quitaron en la fase de seguridad.)
2. **Dos formas de hablar.** `transferencias` → `cuentas` es una **llamada**: espera la
   respuesta. `transferencias` → `auditoria`/`notificaciones` es un **evento**: lo deja
   en Kafka y sigue sin esperar a nadie. (Turnos 04 y 07.)
3. **Cada base de datos tiene un único dueño.** Si `transferencias` necesita un saldo, se
   lo **pregunta** a `cuentas`; jamás lee `postgresql-cuentas` directamente. (Turno 03.)

### 3. El gateway: el portero del edificio

El gateway es el **portero** de un edificio de oficinas. Los visitantes no necesitan saber
en qué piso está cada oficina: dicen *"vengo a Cuentas"* y el portero los manda al piso
correcto. Por el camino, el portero hace cosas que, si no las hiciera él, tendría que
repetir cada oficina:

| Lo que hace el portero | Cómo lo hace el gateway de NubeBank |
|---|---|
| Dirige a cada visitante a su oficina | `location /api/cuentas { proxy_pass http://cuentas; }` |
| **Le pone una etiqueta con un número** a cada visitante | `X-Request-Id`: si no trae uno, le asigna uno nuevo |
| No deja pasar a una multitud de golpe | Límite de 10 peticiones/s por IP (`429` si te pasas); 2/s en el login |
| Anota en su libro quién entró, a dónde y cuánto tardó | Log de acceso en JSON, una línea por petición |
| Hay puertas que no se abren a visitantes | `/auth/admin` → `403`; `/metrics` → `404` |

Este turno va del segundo punto: **la etiqueta**.

### 4. El id de correlación: la etiqueta que todos anotan

En un hospital, al paciente le ponen una **pulsera con un número** en la entrada. Rayos X,
laboratorio y farmacia anotan ese número en todo lo que le hacen. Si mañana alguien
pregunta *"¿qué le pasó a este paciente?"*, se buscan todos los papeles con ese número y
la historia aparece completa, en orden.

En NubeBank la pulsera es la cabecera **`X-Request-Id`**:

```mermaid
sequenceDiagram
    autonumber
    participant V as Valentina
    participant G as gateway
    participant T as transferencias
    participant C as cuentas
    participant K as Kafka
    participant A as auditoria
    participant N as notificaciones
    V->>G: POST /api/transferencias
    Note over G: ¿trae X-Request-Id?<br/>no → genera "e5cd09…"
    G->>T: X-Request-Id: e5cd09…
    T->>C: GET cuenta origen / destino (mismo id)
    T->>C: POST retiro (mismo id)
    T->>C: POST depósito (mismo id)
    T-->>K: evento con cabecera x-request-id: e5cd09…
    K-->>A: (guarda request_id en su tabla)
    K-->>N: (lo escribe en su log)
    G->>V: 201 + X-Request-Id: e5cd09…
```

Tres reglas hacen que funcione, y si **una** pieza las rompe, el hilo se corta ahí:

1. **Quien recibe, lo adopta.** Si la petición trae id, se usa ese; si no, se crea uno.
2. **Quien llama, lo propaga.** Toda llamada a otro servicio lleva el mismo id. También
   los eventos de Kafka, como cabecera del mensaje y como campo del evento.
3. **Quien escribe, lo anota.** Cada línea de log que tenga que ver con esa petición
   incluye `requestId`.

> 💡 El id también vuelve **al cliente** en la respuesta. Es lo que un buen centro de
> contacto le pide a quien llama: *"¿me dice el código que le salió en pantalla?"*. El
> portal de NubeBank lo muestra en *Operaciones → Trazabilidad de tu sesión*.

---

## 📖 Lee el código real

**Regla 1 en el gateway** ([`gateway/openshift/gateway.yaml`](../gateway/openshift/gateway.yaml)).
`$request_id` es un valor aleatorio que nginx genera para cada petición:

```nginx
# --- Id de correlación: usa el que venga, o genera uno nuevo ---
map $http_x_request_id $req_id {
  default $http_x_request_id;
  ""      $request_id;
}
...
proxy_set_header X-Request-Id $req_id;      # se lo pasa al servicio
add_header X-Request-Id $req_id always;     # y se lo devuelve al cliente
```

**Regla 1 en cada servicio** ([`servicios/transferencias/src/server.js`](../servicios/transferencias/src/server.js)).
El mismo patrón está en los seis:

```js
app.use((req, res, next) => {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();   // adopta o crea
  res.set("X-Request-Id", req.id);
  ...
  log("info", "peticion", { requestId: req.id, metodo: req.method, ruta: req.originalUrl, estado: res.statusCode, ms: ... });
```

**Regla 2 por HTTP** ([`servicios/transferencias/src/cuentas-api.js`](../servicios/transferencias/src/cuentas-api.js)):

```js
const headers = { "X-Request-Id": requestId || "", Authorization: `Bearer ${token}` };
```

**Regla 2 por Kafka** ([`servicios/transferencias/src/publicador.js`](../servicios/transferencias/src/publicador.js)).
El id se guarda en la tabla `transferencias` (columna `request_id`) y el publicador lo
copia al evento, aunque lo publique segundos después y desde otro pod:

```js
requestId: e.request_id,
...
headers: { "ce-type": evento.tipo, "x-request-id": e.request_id || "" },
```

> 🔎 **Mira con lupa.** Busca en [`servicios/auditoria/src/server.js`](../servicios/auditoria/src/server.js)
> qué hace Auditoría con `ev.requestId` cuando consume un evento. ¿Lo **guarda**? ¿Lo
> **escribe en un log**? Apunta tu respuesta: el laboratorio L3 la pone a prueba.

---

## 🔬 Laboratorio

Prepara **dos terminales de PowerShell** y en cada una ejecuta:

```powershell
$env:KUBECONFIG = "$HOME\.kube\crc-admin"; oc project nubebank-dev
```

### L1 · Dibuja el mapa tú mismo (15 min)

El mapa de arriba lo dibujé yo. Un arquitecto no se fía de un diagrama: lo **contrasta**
con lo que corre de verdad.

```powershell
oc get deploy,statefulset -n nubebank-dev
oc get route -n nubebank-dev
oc get service -n nubebank-dev
oc get project | Select-String nubebank
```

🔮 Antes de mirar la salida, predice: ¿cuántas Routes tendrá `nubebank-dev`? ¿Cuántos
Services?

<details><summary>👀 Qué deberías ver y por qué</summary>

- **8 Deployments y 3 StatefulSets.** Los StatefulSets son las tres PostgreSQL: necesitan
  un nombre y un disco **estables** (`postgresql-cuentas-0` siempre es el mismo). Mongo va
  en un Deployment con un solo pod. ¿Por qué esa diferencia? Turno 03.
- **Una sola Route** (`api`). Es la regla "solo hay una puerta", comprobada.
- **Muchos Services.** Cada pieza tiene uno: es su **nombre estable dentro del clúster**
  (`cuentas.nubebank-dev.svc.cluster.local`). El gateway habla con ese nombre, nunca con un pod.
- **Siete proyectos `nubebank-*`**: `dev` (el banco), `iam` (Keycloak), `eventos` (Kafka),
  `vault` (secretos), `operacion` (consola), `almacen` (backups S3) y `ci` (pipelines).
  Separar en proyectos es separar **permisos y cuotas**. ¿Por qué la consola vive fuera de
  `nubebank-dev`? Pista: si el banco se cae, ¿quién lo mira?
</details>

Ahora ábrelo en la consola web de OpenShift: **Developer → Topology**, proyecto
`nubebank-dev`. Las flechas que ves salen de la anotación `app.openshift.io/connects-to`
del gateway. Son **documentación**, no tráfico real: ¿coinciden con el mapa?

### L2 · Sigue a una transferencia con tus propios ojos (20 min) ⭐

Vas a hacer lo mismo que hizo Valentina: una transferencia de $1 a Matías. Pero esta vez
**tú eliges la pulsera**.

**Terminal 1** (prepara y envía):

```powershell
$U   = "https://api-nubebank-dev.apps-crc.testing"
$tok = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 valentina   # token de 5 min
$rid = "turno00-$(Get-Random -Maximum 99999)"
@{ cuentaOrigen = "NB2321475829"; cuentaDestino = "NB8842612139"; monto = "1"; descripcion = "Turno 00: sigue mi rastro" } |
  ConvertTo-Json | Set-Content -Encoding utf8 $env:TEMP\t00.json

curl.exe -sk -i -X POST "$U/api/transferencias" `
  -H "Authorization: Bearer $tok" -H "Content-Type: application/json" `
  -H "X-Request-Id: $rid" -H "Idempotency-Key: $rid" --data-binary "@$env:TEMP\t00.json"
$rid
```

> `token-prueba.ps1` saca la contraseña de prueba de Valentina de Vault, sin mostrarla, y
> pide un token a Keycloak. Cómo funciona eso es el turno 05.

🔮 **Predice antes de buscar** (escríbelo):
1. ¿En los logs de qué servicios aparecerá tu `$rid`? ¿Aparecerá en `clientes`?
2. ¿Cuántas líneas dejará `cuentas`?
3. ¿Aparecerá en `auditoria`? (Recuerda lo que viste con lupa.)

**Terminal 1** (busca la pulsera en todos los servicios):

```powershell
function Buscar-Rastro([string]$Id, [int]$Minutos = 10) {
  foreach ($s in "gateway","transferencias","cuentas","clientes","auditoria","notificaciones","asistente") {
    foreach ($p in (oc get pods -l app.kubernetes.io/name=$s -o name)) {
      oc logs $p --since="$($Minutos)m" 2>$null | Select-String -SimpleMatch $Id |
        ForEach-Object { "[$s] $($_.Line)" }
    }
  }
}
Buscar-Rastro $rid
```

<details><summary>👀 Qué deberías ver y por qué</summary>

Este es un rastro real del laboratorio (recortado):

```
[gateway]        "requestId":"turno00-20064","metodo":"POST","ruta":"/api/transferencias","estado":201,"ms":0.061
[transferencias] "msg":"transferencia registrada","requestId":"turno00-20064","transferencia":"b90e2fc8-…"
[transferencias] "msg":"transferencia procesada","requestId":"turno00-20064","estado":"COMPLETADA"
[cuentas]        "msg":"peticion","requestId":"turno00-20064","metodo":"GET","ruta":"/api/cuentas/NB8842612139","estado":200
[cuentas]        "msg":"peticion","requestId":"turno00-20064","metodo":"GET","ruta":"/api/cuentas/NB2321475829","estado":200
[cuentas]        "msg":"movimiento aplicado","requestId":"turno00-20064","tipo":"RETIRO","monto":"1.00"
[cuentas]        "msg":"movimiento aplicado","requestId":"turno00-20064","tipo":"DEPOSITO","monto":"1.00"
[notificaciones] "msg":"notificación enviada","para":"titular de NB2321475829","requestId":"turno00-20064","particion":2
[notificaciones] "msg":"notificación enviada","para":"titular de NB8842612139","requestId":"turno00-20064","particion":2
```

- **`clientes` no aparece.** Para transferir no hace falta saber quién es el cliente, solo
  de quién es la cuenta, y eso lo sabe `cuentas`. El mapa dice "puede hablar con"; el
  rastro dice "habló con". **No son lo mismo.**
- **`cuentas` deja 6 líneas.** Dos consultas (origen y destino, **en paralelo**: mira las
  horas) y dos movimientos, cada uno con su línea de `peticion`. El orden es la **saga**:
  primero retira de Valentina y **después** deposita a Matías. ¿Qué pasa si se cae entre
  las dos? Turno 04.
- **`notificaciones` aparece ~100 ms después**, aunque nadie la llamó. Le llegó por Kafka,
  y el id viajó **dentro del evento**. La regla 2 funciona también sin HTTP.
- **`auditoria` no aparece.** No es un fallo de Kafka. Lo explica el L3.
- **El orden de las líneas engaña.** Las ves agrupadas por servicio porque así las buscaste,
  no por hora. Ordenar por `ts` es justo lo que hace la herramienta del L3.
- `"ms":0.061` en el gateway son **segundos** (es el `$request_time` de nginx); en los
  servicios, `ms` son milisegundos. Dos piezas, dos unidades, el mismo nombre de campo. Un
  clásico. Los estándares de observabilidad (turno 08) existen para evitarlo.
</details>

### L3 · La herramienta del turno de guardia: Rastrear (15 min)

Buscar con `oc logs` pod a pod funciona, pero es lento y exige permisos de administrador.
La consola de operación hace lo mismo **para quien está de guardia**.

1. Abre `https://api-nubebank-dev.apps-crc.testing/operaciones/` (usuario `admin.app`).
2. Pestaña **Rastrear petición**: pega tu `$rid` y pulsa *Buscar*.
3. Compara con tu salida del L2: mismas líneas, pero **ordenadas por hora** y con el pod
   de cada una.

Ahora, el misterio de Auditoría. **Si no está en los logs, ¿se perdió el evento?** Pregúntale
a Auditoría directamente, como haría una ejecutiva del banco:

```powershell
$tid = "<pega aquí el id de la transferencia que te devolvió el POST>"
$te  = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 eva.ejecutiva
curl.exe -sk -H "Authorization: Bearer $te" "$U/api/auditoria?transferencia=$tid" |
  ConvertFrom-Json | Format-Table tipo, estado, request_id, particion, offset_kafka, consumido_por
```

<details><summary>👀 Qué deberías ver y por qué</summary>

```
tipo                              estado     request_id    particion offset_kafka consumido_por
nubebank.transferencia.completada COMPLETADA turno00-20064         2         3947 auditoria-669554b8f6-98x4g
nubebank.transferencia.debitada   DEBITADA   turno00-20064         2         3946 auditoria-669554b8f6-98x4g
nubebank.transferencia.pendiente  PENDIENTE  turno00-20064         2         3945 auditoria-669554b8f6-98x4g
```

- **Auditoría sí lo tiene**, y con más detalle que cualquier log: los tres estados de la
  saga, la partición y el *offset* de Kafka y qué pod lo consumió. Simplemente **guarda**
  el id en su tabla y **no lo escribe en su log** cuando consume.
- Esto separa dos tipos de rastro:

| | **Rastro en logs** | **Rastro en datos** |
|---|---|---|
| Ejemplo | Rastrear, `oc logs` | Tabla `eventos` de Auditoría, columna `request_id` de `transferencias` y `movimientos` |
| Cuánto dura | Lo que viva el pod y su log (minutos u horas en CRC) | Lo que dure la base de datos: **años** |
| Para qué | El incidente de **ahora**: ¿dónde se rompió? | La reclamación de **ayer**: ¿qué pasó con su dinero? |
| Quién lo ve | Operaciones | Negocio, auditoría, el regulador |

- **Rastrear tiene un punto ciego**, y ahora sabes cuál es: solo ve lo que se escribe en un
  log. Una herramienta de observabilidad es tan buena como la disciplina de **todos** los
  servicios. Un solo servicio que no anota el id corta el hilo.
- 🏛️ ¿Lo arreglarías añadiendo un `log("info", "evento auditado", { requestId: ev.requestId, … })`?
  Seguramente sí. Pero piensa qué cuesta: Auditoría consume **cada** evento del banco, así
  que serían miles de líneas de log al día que repiten lo que ya está en la tabla. Decidir
  qué se loguea y qué no también es diseño.
</details>

### L4 · Rómpelo: el silencio también es una pista (15 min)

Vas a apagar `cuentas` y repetir la transferencia.

🔮 **Predice:**
1. ¿Qué código HTTP recibirá Valentina?
2. ¿Quedará la transferencia registrada en `transferencias`, aunque sea como `PENDIENTE`?
3. ¿Qué servicios aparecerán en el rastro?

**Terminal 2** (rompe):

```powershell
oc scale deploy/cuentas --replicas=0
oc get pods -l app.kubernetes.io/name=cuentas -w     # espera a que no quede ninguno; Ctrl+C
```

**Terminal 1** (otra transferencia con otra pulsera; repite el bloque del L2 con un
`$rid` nuevo y luego):

```powershell
$rid = "turno00-roto-$(Get-Random -Maximum 9999)"
curl.exe -sk -i -X POST "$U/api/transferencias" `
  -H "Authorization: Bearer $tok" -H "Content-Type: application/json" `
  -H "X-Request-Id: $rid" -H "Idempotency-Key: $rid" --data-binary "@$env:TEMP\t00.json"
Buscar-Rastro $rid
```

> Si recibes `401`, el token caducó (dura 5 min): vuelve a pedir `$tok`.

**Cómo volver** (hazlo en cuanto termines de mirar):

```powershell
oc scale deploy/cuentas --replicas=2
oc rollout status deploy/cuentas
```

> ⚠️ **Aquí Argo CD no te salva.** Ignora el número de réplicas de los servicios que
> tienen autoescalado (HPA), para no pelearse con él. Y un HPA **no despierta** un
> Deployment que está a 0. Si no lo restauras tú, `cuentas` se queda apagado.

<details><summary>👀 Qué deberías ver y por qué</summary>

```
HTTP/1.1 503 Service Unavailable
x-request-id: turno00-roto-8401
{"error":"El servicio de Cuentas no está disponible, intenta más tarde"}

[gateway]        "requestId":"turno00-roto-8401","ruta":"/api/transferencias","estado":503,"ms":0.212
[transferencias] "msg":"peticion","requestId":"turno00-roto-8401","ruta":"/api/transferencias","estado":503,"ms":207
```

- **No se registró nada.** `transferencias` valida las cuentas **antes** de escribir la
  intención. Si `cuentas` no responde en ese momento, rechaza con `503` y no guarda la
  transferencia. Para el cliente, esa transferencia **nunca existió**: no está "pendiente",
  no se "perdió". El banco le dijo que no.
- **El rastro tiene dos líneas y un silencio.** Nada de `cuentas`. Cuando el hilo se corta,
  **el último servicio que aparece es el que no pudo seguir**, y el primero que falta es
  el sospechoso. Aquí la causa no está en ningún log, porque `cuentas` no existía. Está en
  el estado del clúster (`oc get pods`), no en los logs.
- **`transferencias` no explica por qué.** Su única línea dice `503`, sin causa. El error
  `ECONNREFUSED` contra Cuentas se convirtió en un mensaje de negocio y no se escribió en
  el log. Es otra laguna de observabilidad, igual que la de Auditoría: un `log("warn", …)`
  en ese `catch` habría señalado al culpable directamente.
- **Compara con el turno 01.** Allí, con la base de datos caída, el error salía del
  **gateway** (`502`/`503` porque el Service se quedaba sin pods). Aquí `transferencias`
  está sano y es **él** quien responde `503` con un mensaje claro. Mismo código HTTP,
  dos historias distintas. El `X-Request-Id` y el campo `upstream` del gateway te dicen
  cuál es cuál.
</details>

### L5 · Resuelve el ticket NB-0100 (15 min) 🕵️

Este no se ejecuta: se razona, como en una guardia real. Estas son las líneas de log que
encontró el turno de noche buscando por las cuentas de Valentina. Están **recortadas y
ordenadas por hora**, y los ids son inventados:

```
15:47:02.118 [transferencias] "msg":"transferencia registrada","requestId":"8f3a…","transferencia":"41d2…","monto":"25000"
15:47:02.171 [cuentas]        "msg":"movimiento aplicado","requestId":"8f3a…","tipo":"RETIRO","monto":"25000.00"
15:47:02.183 [cuentas]        "msg":"movimiento aplicado","requestId":"8f3a…","tipo":"DEPOSITO","monto":"25000.00"
15:47:02.190 [transferencias] "msg":"transferencia procesada","requestId":"8f3a…","transferencia":"41d2…","estado":"COMPLETADA"
15:47:02     [gateway]        "requestId":"8f3a…","metodo":"POST","ruta":"/api/transferencias","estado":201,"ms":0.094
15:47:31.540 [transferencias] "msg":"transferencia registrada","requestId":"c07e…","transferencia":"9be0…","monto":"25000"
15:47:31.611 [transferencias] "msg":"transferencia procesada","requestId":"c07e…","transferencia":"9be0…","estado":"COMPLETADA"
15:47:31     [gateway]        "requestId":"c07e…","metodo":"POST","ruta":"/api/transferencias","estado":201,"ms":0.081
```

🔮 Responde por escrito:
1. ¿Cuántas transferencias de $25.000 hizo Valentina? ¿Cuántas se completaron?
2. El banco respondió `201` en 94 ms a la primera. Entonces, ¿por qué Valentina vio
   *"Procesando…"* y luego un error?
3. ¿"Desapareció" alguna? ¿Qué le dices por teléfono?
4. ¿Por qué el banco no se dio cuenta de que la segunda era **la misma intención** que la
   primera? (Pista: lee la línea 879 de
   [`servicios/transferencias/public/index.html`](../servicios/transferencias/public/index.html).)

<details><summary>👀 La solución (no la abras sin escribir la tuya)</summary>

1. **Dos, y las dos se completaron.** `41d2…` (pulsera `8f3a…`) y `9be0…` (pulsera `c07e…`),
   separadas por 29 segundos.
2. **La respuesta se perdió por el camino de vuelta.** El banco hizo todo bien y el gateway
   **envió** el `201`. Pero entre el gateway y el celular de Valentina había un tren entrando
   en un túnel. El navegador esperó (*"Procesando…"*), la conexión se cortó y `fetch` falló.
   El portal mostró el error y **volvió a activar el botón**. Valentina, razonablemente,
   pulsó otra vez. Que el gateway registre `201` significa *"lo mandé"*, no *"le llegó"*.
   Ningún log del servidor puede ver lo que pasa después.
3. **No desapareció ninguna.** La primera es `41d2…` y está completa. Para Valentina
   "desapareció" porque la app nunca le mostró la confirmación. Le dices que hubo un
   **cobro duplicado**: le das los dos números de seguimiento, se abre una incidencia y se
   le devuelven $25.000 (o se le pide a Matías que los devuelva, según la política del banco).
4. **Porque el portal genera una `Idempotency-Key` nueva en cada clic**
   (`crypto.randomUUID()` dentro del `onclick`). Para el servidor, dos claves distintas
   son dos intenciones distintas. La clave debería crearse **una vez por intención**, al
   entrar en el paso de confirmación, y reutilizarse en cada reintento. Así el segundo clic
   habría recibido `Idempotent-Replay: true` y la **misma** transferencia `41d2…`. El portal
   dice *"protegida contra envíos duplicados"*, y lo está **solo** contra el doble clic
   rápido, no contra el reintento tras un error de red, que es justo cuando hace falta.

**Lo que este ticket enseña del mapa:** sin `X-Request-Id`, el turno de noche habría visto
"dos transferencias de Valentina a Matías de $25.000" y no podría saber si eran dos
órdenes o una repetida, ni en qué momento exacto la vio el banco. **La pulsera prueba lo
que pasó en el servidor. La clave de idempotencia es lo que habría evitado el problema.**
Son dos cabeceras distintas para dos problemas distintos.

> 🧪 Este hallazgo sobre el portal es **real** y está en tu NubeBank. En el turno 04
> reproducirás el corte de la respuesta y lo arreglarás.
</details>

**Explícaselo a alguien de negocio:** *"Cada operación lleva un número de seguimiento,
como un paquete de mensajería. Con ese número sabemos por qué ventanillas pasó y en cuál
se quedó. Si el cliente nos da el número que le salió en pantalla, encontramos su caso en
segundos y no en horas."*

---

## 🏛️ Decisión de arquitecto

> **¿Basta un `X-Request-Id` en los logs, o hace falta trazado distribuido?**

Lo que tiene NubeBank es la versión **artesanal** de una idea que tiene estándar:
*distributed tracing* (OpenTelemetry). Allí cada petición lleva un `traceparent` (estándar
W3C), cada servicio abre un **span** ("estuve aquí de tal a tal ms, y llamé a…") y un
sistema central (Tempo, Jaeger) dibuja el árbol con tiempos.

| | **A · `X-Request-Id` + logs** (NubeBank hoy) | **B · OpenTelemetry + Tempo** |
|---|---|---|
| Qué responde | *"¿Por qué servicios pasó y qué dijo cada uno?"* | Lo mismo, más *"¿dónde se fueron los 20 s?"*, con un diagrama de tiempos |
| Coste de adopción | Un middleware de 5 líneas por servicio | SDK en cada servicio, un *collector*, un almacén de trazas, más CPU y memoria |
| Por Kafka | A mano (lo haces tú en el publicador) | A mano también, o con instrumentación del cliente Kafka |
| Punto ciego | Lo que no se loguea (Auditoría, el `catch` de transferencias) | Lo que no se instrumenta, más el **muestreo**: en producción se guarda solo una fracción de las trazas |
| Retención | La de los logs | La del almacén de trazas (suele ser corta y cara) |

No es "uno o el otro": muchos bancos usan **los dos**, y el `X-Request-Id` es el que se le
muestra al cliente y queda en la base de datos. La pregunta real es **cuándo** pagar B.
Una pista: el ticket NB-0100 se resolvió entero con A. ¿Qué ticket **no** podrías resolver
sin B?

✍️ **Para tu cuaderno:** escribe esa decisión para NubeBank. Cuenta qué incidente te
haría cambiar de A a B y qué estarías dispuesto a pagar por ello (CPU, memoria, una pieza
más que operar en CRC).

---

## 📜 Historia de guerra: el portero que no quería abrir

El gateway es **la única puerta**. Esa ventaja tiene una cara oscura: si el portero no se
presenta a trabajar, el edificio entero cierra, aunque las seis oficinas estén abiertas y
sanas.

En NubeBank eso pasó de una forma sutil. nginx, por defecto, **resuelve los nombres de los
servicios una sola vez, al arrancar**. Si en ese instante el DNS del clúster no responde, o
uno de los Services no existe todavía, nginx **se niega a iniciar**. Basta con que falte
**uno** de los ocho `upstream` para que se caiga la puerta de todos. Y en este laboratorio
el DNS del CRC se corta de vez en cuando: tras un reinicio, al reanudar el PC, o cuando
están activas a la vez la Wi-Fi y el cable.

La solución está en el YAML del gateway, con su comentario:

```nginx
# Sin esto, nginx resuelve los nombres SOLO al arrancar: si el DNS del
# clúster aún no responde (p. ej. tras un corte de luz) o un Service no
# existe, nginx se niega a iniciar. Con "resolver" + "resolve" arranca
# igual y vuelve a consultar el DNS cada 10 s.
resolver ${NGINX_LOCAL_RESOLVERS} valid=10s ipv6=off;
...
upstream cuentas { zone up_cuentas 64k; server cuentas.nubebank-dev.svc.cluster.local:8080 resolve; keepalive 16; }
```

**Lección:** la pieza que centraliza (gateway, Keycloak, Kafka, Vault) debe ser **la más
tolerante** del sistema. No puede depender de que todo lo demás esté listo para arrancar
ella. Si una dependencia falta, arranca igual y degrada solo la ruta afectada: `502` en
`/api/cuentas`, pero el portal y el login siguen funcionando. Es la misma regla de oro de
las sondas del turno 01, aplicada a otra pieza.

---

## ✅ Compruébate

<details><summary>1. Llamas a <code>/api/clientes</code> sin cabecera <code>X-Request-Id</code>. ¿Quién genera el id y qué aspecto tiene?</summary>

El **gateway**, con `$request_id` de nginx: 32 caracteres hexadecimales (por ejemplo,
`e5cd099e91f2b2ff0e35969fd2a4c4df`). Los servicios solo generan un UUID propio si les
llega una petición **sin** id, y eso solo pasa si alguien los llama sin pasar por el
gateway, desde otro pod del clúster. Compruébalo con `curl.exe -sk -D - -o NUL "$U/api/clientes"`.
</details>

<details><summary>2. Un cliente te da un <code>X-Request-Id</code> de hace tres semanas. ¿Rastrear te sirve? ¿Dónde buscas?</summary>

Seguramente no: Rastrear lee los logs **actuales** de los pods, y esos logs no duran tres
semanas, porque mueren con el pod o rotan. Buscas en los **datos**: columna `request_id` de
`transferencias` y `movimientos`, y tabla `eventos` de Auditoría. (Si hubiera un sistema
de logs centralizado con retención larga, también allí. Turno 08.)
</details>

<details><summary>3. ¿Por qué no aparece <code>clientes</code> en el rastro de una transferencia, si el mapa dice que <code>cuentas</code> puede llamarlo?</summary>

Porque `cuentas` solo llama a `clientes` al **abrir una cuenta**, para comprobar que el
cliente existe. Para mover dinero le basta su propia tabla. El mapa muestra dependencias
**posibles**; el rastro, las **reales** de una petición concreta.
</details>

<details><summary>4. El rastro de una petición acaba en el gateway con <code>502</code> y no aparece ningún servicio. ¿Qué significa?</summary>

Que el gateway **no encontró a nadie** a quien entregar la petición: el Service no tenía
pods listos (todos fuera por readiness, como en el turno 01, o a 0 réplicas), o el nombre
no resolvía. El campo `upstream` vacío o con error en el log del gateway lo confirma. El
siguiente paso es `oc get pods` y `oc get endpoints <servicio>`, no buscar en logs.
</details>

<details><summary>5. Un compañero propone que cada servicio tenga su propia Route "para no depender del gateway". ¿Qué le respondes?</summary>

Que ganaría independencia, pero cada servicio tendría que reimplementar lo que hoy hace el
portero: id de correlación, límite de peticiones, bloqueo de `/metrics` y de `/auth/admin`
y logs de acceso uniformes. Y la superficie expuesta a Internet pasaría de **una** puerta a
seis. NubeBank hizo justo el camino contrario: quitó las Routes de `clientes` y `cuentas`.
La dependencia del gateway se mitiga con réplicas (tiene 2), PDB y arranque tolerante (la
historia de guerra), no eliminándolo.
</details>

---

## ✍️ Tu entrada del cuaderno

Copia la plantilla de [cuaderno.md](cuaderno.md) y responde:
**"Trazabilidad de NubeBank: qué rastro guarda y dónde"**. Decide si cierras las dos lagunas
que encontraste (Auditoría no loguea el id; `transferencias` no loguea la causa del `503`),
y si das el salto a OpenTelemetry. Para cada decisión, indica qué sacrificas.

## 🔭 Profundiza

- El middleware de correlación en los seis servicios: busca `X-Request-Id` en
  `servicios/*/src/server.js`. ¿Hay alguno que **no** escriba la línea `peticion`?
  (Mira `auditoria`.)
- La consola por dentro: [`servicios/consola/src/diagnostico.js`](../servicios/consola/src/diagnostico.js),
  función `rastrear`. Fíjate en que **censura** tokens y contraseñas antes de mostrarte un
  log. ¿Por qué hace falta eso si los servicios "no deberían" escribirlos?
- [W3C Trace Context](https://www.w3.org/TR/trace-context/) y
  [OpenTelemetry: conceptos](https://opentelemetry.io/docs/concepts/signals/traces/).
- Siguiente turno → [**01 · El proceso que se cura solo**](01-el-proceso-que-se-cura-solo.md):
  ya sabes **dónde** está cada pieza. Ahora, qué hace Kubernetes para mantenerla viva.

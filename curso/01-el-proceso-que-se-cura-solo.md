# Turno 01 · El proceso que se cura solo

[← Mapa del curso](README.md) · Duración: ~90 min · Piezas: `clientes`, `mongodb-clientes`, consola de operación

---

## 🚨 Incidente

> **Ticket NB-0117 · Prioridad alta**
> *"Anoche la base de datos de Clientes estuvo parada 6 minutos por mantenimiento (2:00 a
> 2:06). Cuentas y Transferencias volvieron en cuanto volvieron sus bases de datos. Clientes
> no: volvió pasadas las 2:07, sus dos pods acumularon 5 reinicios cada uno y estuvieron en
> `CrashLoopBackOff`. ¿Por qué Clientes tardó más que la propia base de datos, y por qué se
> reinició si su código no tiene ningún fallo?"*

Ese ticket es inventado, pero el error es real y muy común. Al terminar el turno sabrás
encontrarlo en 30 segundos leyendo un YAML, y sabrás por qué el NubeBank que tienes **no** lo comete.

## 🎯 Al terminar sabrás

- Qué son **imagen**, **contenedor** y **Pod**, y en qué se diferencian.
- La idea central de Kubernetes: **estado deseado** y **bucles de reconciliación**.
- Para qué sirve cada **sonda**: *startup*, *liveness* y *readiness*. Qué hace Kubernetes
  cuando falla cada una y qué debe comprobar cada una en tu código.
- Diferenciar en vivo entre **reiniciar un contenedor** y **reemplazar un Pod**.

---

## 🧠 La idea

### 1. Imagen, contenedor, Pod: tres palabras que se confunden

Como programador ya conoces esta relación:

| Kubernetes | Analogía de programador | En NubeBank |
|---|---|---|
| **Imagen** | Una **clase** compilada: código + dependencias + sistema base, congelados e inmutables | `nubebank-dev/clientes:latest` (Node 22 sobre UBI 9 + tu `src/`) |
| **Contenedor** | Una **instancia** de esa clase: un proceso vivo, aislado, con su propio sistema de ficheros | El proceso `node src/server.js` corriendo |
| **Pod** | El **objeto que envuelve** a uno o varios contenedores que comparten IP, puertos y ciclo de vida | `clientes-7d9f…-x2k4p`: un contenedor, una IP propia |

Dos detalles que importan desde el primer día:

- **El Pod es desechable.** Tiene IP propia, pero esa IP muere con él. Nadie debería
  hablar con un Pod por su IP ni por su nombre. (Para eso existe el *Service*: turno 02.)
- **Un contenedor puede reiniciarse dentro del mismo Pod** (mismo nombre, mismo IP,
  `RESTARTS` +1), o **el Pod entero puede reemplazarse** (nombre nuevo, IP nueva). Son
  dos mecanismos distintos y hoy los vas a provocar los dos.

### 2. Estado deseado: Kubernetes es un termostato, no un mando a distancia

Con un **mando a distancia** dices *"enciende la calefacción"*. Si alguien la apaga, se queda apagada.

Con un **termostato** dices *"quiero 22 °C"*. Un bucle mide sin parar la temperatura, la
compara con la que pediste y corrige la diferencia. No le dices *qué hacer*, sino *cómo
quieres que esté*.

Kubernetes es **un montón de termostatos** (llamados *controladores*). Tú le das un YAML
que dice *"quiero 2 réplicas de clientes"* y un controlador repite para siempre:

```mermaid
flowchart LR
    D["📄 Estado deseado<br/>replicas: 2"] --> C{"🔁 Controlador<br/>¿real = deseado?"}
    R["👀 Estado real<br/>pods vivos: 1"] --> C
    C -- "falta 1" --> A["➕ Crea un Pod"]
    C -- "sobra 1" --> B["➖ Borra un Pod"]
    C -- "igual" --> Z["😴 No hace nada"]
    A --> R
    B --> R
```

Esta idea vuelve en **todo** el curso. Argo CD (turno 09) es el mismo termostato, pero un
nivel más arriba: el estado deseado es Git y lo que corrige es el clúster entero.

Para no perderte, la cadena de mando de un Pod de NubeBank es:

```
Deployment "clientes"  ──crea──►  ReplicaSet "clientes-7d9f…"  ──crea──►  Pod "clientes-7d9f…-x2k4p"
 (quiero esta versión,              (quiero 2 copias de                    (1 contenedor:
  así se actualiza)                  esta plantilla exacta)                  node src/server.js)
```

### 3. Las tres sondas: el médico de guardia

Kubernetes no sabe si tu programa funciona; solo sabe si el proceso existe. Para saber más,
**le pregunta a tu código** por HTTP. Piensa en un médico de guardia con tres preguntas:

| Sonda | Pregunta del médico | Si la respuesta es "no"… | Analogía |
|---|---|---|---|
| **startup** | *"¿Ya terminaste de llegar?"* | Espera. Las otras dos no se preguntan hasta que esta pase | Al recién llegado le das tiempo para ponerse el uniforme |
| **liveness** | *"¿Respiras?"* | **Reinicia el contenedor** | Si no respira, reanimación |
| **readiness** | *"¿Puedes atender pacientes ahora?"* | **Lo saca del Service** (deja de recibir tráfico), **sin reiniciarlo** | Si está mareado, lo sientas un rato; no le das una descarga |

```mermaid
flowchart TD
    S["Contenedor arranca"] --> SP{"startup<br/>/salud/vivo"}
    SP -- "falla < 30 veces" --> SP
    SP -- "falla 30 veces" --> K1["🔄 Reinicia contenedor"]
    SP -- "ok" --> L{"liveness<br/>/salud/vivo<br/>cada 10 s"}
    SP -- "ok" --> RD{"readiness<br/>/salud/listo<br/>cada 5 s"}
    L -- "3 fallos seguidos" --> K2["🔄 Reinicia contenedor<br/>RESTARTS +1"]
    RD -- "2 fallos seguidos" --> OUT["🚫 Fuera del Service<br/>READY 0/1, sin reinicio"]
    RD -- "ok" --> IN["✅ Recibe tráfico<br/>READY 1/1"]
```

**La regla de oro, que es también la solución del ticket NB-0117:**

> **Liveness** solo debe fallar si **reiniciar este proceso lo arregla** (se colgó, se quedó
> sin memoria, entró en un bucle infinito).
> **Readiness** puede fallar por cualquier motivo por el que **ahora no deba recibir tráfico**
> (su base de datos no responde, todavía está calentando la caché…).

---

## 📖 Lee el código real

Así lo implementa NubeBank. Fíjate en los comentarios, que son la regla de oro escrita en el código.

[`servicios/clientes/src/server.js`](../servicios/clientes/src/server.js):

```js
// LIVENESS: "¿el proceso está vivo?". NO consulta la BD: si Mongo se cae,
// reiniciar este pod no arregla nada (y reiniciaría todos a la vez).
app.get("/salud/vivo", (req, res) => res.json({ estado: "vivo" }));

// READINESS: "¿puedo recibir tráfico?". Si la BD no responde, el pod sale
// del Service (no le llegan peticiones) pero NO se reinicia.
app.get("/salud/listo", async (req, res) => {
  try {
    if (!clientes) throw new Error("sin conexión");
    await client.db("admin").command({ ping: 1 });
    res.json({ estado: "listo", mongo: "ok" });
  } catch (err) {
    res.status(503).json({ estado: "no-listo", mongo: err.message });
  }
});
```

[`servicios/clientes/openshift/30-clientes.yaml`](../servicios/clientes/openshift/30-clientes.yaml):

```yaml
startupProbe:
  httpGet: { path: /salud/vivo, port: http }
  periodSeconds: 2
  failureThreshold: 30           # hasta 60 s para arrancar
livenessProbe:
  httpGet: { path: /salud/vivo, port: http }
  periodSeconds: 10
  failureThreshold: 3            # 3 fallos x 10 s = 30 s sin respirar -> reinicio
readinessProbe:
  httpGet: { path: /salud/listo, port: http }
  periodSeconds: 5
  timeoutSeconds: 4              # el ping a Mongo puede tardar hasta 3 s (default: 1 s)
  failureThreshold: 2            # 2 fallos x 5 s = ~10 s -> fuera del Service
```

> 🔢 **Haz la cuenta.** Si la base de datos se cae, ¿cuánto tarda como máximo un pod de
> clientes en dejar de recibir tráfico? ¿Y cuánto tiempo tendría que estar colgado el
> proceso para que Kubernetes lo reinicie?

---

## 🔬 Laboratorio

Prepara **tres terminales de PowerShell** y en cada una ejecuta:

```powershell
$env:KUBECONFIG = "$HOME\.crc\machines\crc\kubeconfig"; oc project nubebank-dev
```

Abre también la consola de operación, pestaña **Estado**.

### L1 · Mira antes de tocar (10 min)

```powershell
oc get pods -l app.kubernetes.io/name=clientes -o wide
```

Apunta en tu cuaderno los **nombres**, las **IP** y la columna **RESTARTS** de los dos pods.
Los vas a necesitar para comparar.

Ahora sube por la cadena de mando:

```powershell
$pod = (oc get pods -l app.kubernetes.io/name=clientes -o name | Select-Object -First 1)
oc get $pod -o jsonpath='{.metadata.ownerReferences[0].kind}/{.metadata.ownerReferences[0].name}{"\n"}'
oc get replicaset -l app.kubernetes.io/name=clientes
oc describe $pod | Select-String -Context 0,12 "Events:"
```

En los *Events* verás la vida del Pod: asignado a un nodo, imagen descargada, contenedor
creado, arrancado. Si alguna vez falló una sonda, también aparece aquí.

### L2 · Rómpelo A: borra un Pod (10 min)

🔮 **Predice antes de ejecutar** (escríbelo):
1. ¿El pod que aparezca tendrá el mismo nombre?
2. ¿En algún momento habrá 3 pods? ¿Y 1?
3. ¿Cambiará la IP?

**Terminal 1** (observa en vivo):
```powershell
oc get pods -l app.kubernetes.io/name=clientes -o wide -w
```

**Terminal 2** (rompe):
```powershell
$pod = (oc get pods -l app.kubernetes.io/name=clientes -o name | Select-Object -First 1)
oc delete $pod
```

<details><summary>👀 Qué deberías ver y por qué</summary>

- El pod borrado pasa a `Terminating`. **A la vez** aparece uno nuevo con **otro sufijo**
  y **otra IP**. No es el mismo: es un reemplazo.
- El ReplicaSet (el termostato) contó "quiero 2, Ready hay 1" y creó otro **sin que nadie se
  lo pidiera**. Tú no dijiste "crea un pod"; solo quitaste uno.
- `Terminating` tarda unos segundos: es el `preStop: sleep 5` más el apagado ordenado
  (`SIGTERM`). El turno 02 explica por qué es necesario para no perder peticiones.
- **Red de seguridad:** ninguna; ni hace falta. El sistema se ha curado solo.
</details>

### L3 · Rómpelo B: mata el proceso, no el Pod (10 min)

Ahora no borras el Pod: matas el proceso que corre dentro.

🔮 **Predice:** ¿cambiará el nombre del pod? ¿Y la IP? ¿Qué columna se moverá?

**Terminal 2:**
```powershell
$pod = (oc get pods -l app.kubernetes.io/name=clientes -o name | Select-Object -First 1)
oc exec $pod -- sh -c "kill 1"
```

Mira la terminal 1 (que sigue con `-w`).

<details><summary>👀 Qué deberías ver y por qué</summary>

- **Mismo nombre, misma IP.** `RESTARTS` pasa de 0 a 1. El Pod sigue existiendo: es el
  *kubelet* (el agente de Kubernetes en el nodo) el que ha vuelto a arrancar el contenedor
  dentro de él, según su `restartPolicy: Always`.
- ¿Qué pasó dentro? Mira los logs **del contenedor anterior**:
  ```powershell
  oc logs $pod --previous | Select-Object -Last 3
  ```
  Deberías ver `SIGTERM recibido: apagando ordenadamente`. El código de
  `process.on("SIGTERM", …)` cerró el servidor y Mongo con limpieza.
- **Lo que debes quedarte:** *Pod reemplazado* = nombre nuevo (lo decide un controlador).
  *Contenedor reiniciado* = mismo Pod y `RESTARTS` +1 (lo decide el kubelet). Una
  *liveness* fallida produce **lo segundo**.

> Si `RESTARTS` no sube, es que el PID 1 del contenedor no reaccionó a la señal. Mira cuál
> es con `oc exec $pod -- ps -o pid,cmd -p 1`, y prueba
> `oc exec $pod -- sh -c "kill -9 \$(pgrep -f 'node src/server.js')"`.
</details>

### L4 · Rómpelo C: la base de datos se cae (25 min) ⭐

Este es el experimento central del turno, porque reproduce la mitad del ticket NB-0117.

🔮 **Predice** (escríbelo, es la parte importante):
1. Si la base de datos de clientes desaparece ~20 s, ¿se **reiniciarán** los pods de clientes?
2. ¿Qué columna de `oc get pods` cambiará: `READY`, `STATUS` o `RESTARTS`?
3. ¿Qué código HTTP devolverá el banco durante el corte? ¿Y cuando vuelva?

**Terminal 1** (pods de clientes en vivo):
```powershell
oc get pods -l app.kubernetes.io/name=clientes -w
```

**Terminal 2** (el banco visto desde fuera: una petición por segundo, sin token):
```powershell
while ($true) {
  $c = curl.exe -sk -o NUL -w "%{http_code}" https://api-nubebank-dev.apps-crc.testing/api/clientes
  "$(Get-Date -Format HH:mm:ss)  $c"; Start-Sleep 1
}
```
Antes de romper, debería responder **401**. Eso es buena señal: el servicio está vivo y
te rechaza porque no llevas token. *Un 401 es un servicio sano diciendo que no.*

**Terminal 3** (rompe):
```powershell
oc delete pod -l app.kubernetes.io/name=mongodb-clientes
```

Observa las tres a la vez, y también la pestaña **Estado** de la consola.

<details><summary>👀 Qué deberías ver y por qué</summary>

| Momento | Terminal 1 (pods) | Terminal 2 (HTTP) | Qué está pasando |
|---|---|---|---|
| Antes | `1/1 Running 0` | `401` | Todo sano |
| +0-10 s | `1/1` | `401` | Mongo ya murió, pero la readiness necesita 2 fallos x 5 s para enterarse |
| +10 s | **`0/1` Running**, RESTARTS **igual** | **`502`/`503`** | Los pods salen del Service. El gateway no tiene a quién enviar la petición |
| Mongo vuelve | `0/1` → `1/1` | `401` | Readiness pasa otra vez y vuelven al Service. Nada se reinició |

- **Los pods de clientes NO se reiniciaron.** Su liveness (`/salud/vivo`) nunca consultó a
  Mongo, así que siguió diciendo "respiro". Reiniciarlos no habría arreglado nada.
- **Los datos no se perdieron**: Mongo guarda en un volumen persistente (PVC) que sobrevive
  al Pod. Eso es el turno 03.
- **Ojo con los primeros ~10 s:** seguías viendo `401` con Mongo ya muerto. La API comprueba
  el token **antes** de tocar la base de datos, así que tu sonda sin credenciales nunca llegó
  a Mongo. Un cliente real, con token, en ese hueco habría recibido un error. Por eso las
  pruebas de la consola entran **como un cliente de verdad** (`sintetico.e2e`): *una prueba
  que no recorre el camino real no ve las averías del camino real.* (Turno 08.)
- 🏛️ *¿Cómo acortarías ese hueco y qué te costaría?* (Pista: con `periodSeconds` y
  `failureThreshold` más bajos reacciona antes, pero da más falsas alarmas).
- **Red de seguridad:** el Deployment de Mongo recrea su pod solo. Si a los 2 minutos sigue
  sin estar `1/1`, mira `oc describe pod -l app.kubernetes.io/name=mongodb-clientes`.

> ⚠️ Si no vuelve y los pods se quedan sin poder conectar justo después de un reinicio de CRC,
> es el incidente de ztunnel del turno 06. Arreglo rápido:
> `C:\Users\carlos\Claude\Openshift\nubebank\herramientas\mesh-reenganchar.ps1`.
</details>

### L5 · Experimento mental: el ticket NB-0117 (15 min)

Este no se ejecuta: cambiaría código y Argo CD lo revertiría. Se hace con lápiz, que es como
lo hace un arquitecto.

Imagina que un compañero "mejora" la sonda: *"si Mongo no responde, el pod no está vivo"*.
`/salud/vivo` pasa a hacer `ping` a Mongo. Mongo se para **6 minutos** a las 2:00.

Dato que necesitas: la primera vez que un contenedor muere, el kubelet lo rearranca al
momento. Si vuelve a morir, espera, y cada vez el doble (**backoff**): 10 s, 20 s, 40 s, 80 s,
160 s, hasta un máximo de 5 min. Mientras espera, el pod muestra `CrashLoopBackOff`. (Los
tiempos reales bailan unos segundos, porque el kubelet revisa los pods de forma periódica).

🔮 Dibuja la línea de tiempo con los números del YAML. Recuerda que la startup también usa `/salud/vivo`.

<details><summary>👀 La línea de tiempo (no la abras sin dibujar la tuya)</summary>

```
02:00:00  Mongo se para.
02:00:10  (diseño CORRECTO: aquí los pods solo salen del Service; vuelven a las 02:06:05)
02:00:30  3 liveness fallidas (10 s x 3) en LOS DOS pods a la vez -> reinicio 1 de ambos.
02:00:30  Arrancan. Startup = /salud/vivo = ping a Mongo -> falla cada 2 s.
02:01:30  30 fallos de startup (60 s) -> muerto.        Backoff 10 s.  (reinicio 2)
02:01:40  Arranca -> 60 s fallando -> 02:02:40 muerto.   Backoff 20 s.  (reinicio 3)
02:03:00  Arranca -> 60 s fallando -> 02:04:00 muerto.   Backoff 40 s.  (reinicio 4)
02:04:40  Arranca -> 60 s fallando -> 02:05:40 muerto.   Backoff 80 s.  (reinicio 5)
02:06:00  ✅ Mongo vuelve... pero los pods están en CrashLoopBackOff, esperando.
02:07:00  Arranca -> el ping funciona -> listo a las ~02:07:05.
```

El diseño correcto vuelve a las **02:06:05**; el "mejorado", a las **02:07:05**. Y ese minuto
extra es pura **suerte**: depende de en qué punto de la espera pille la vuelta de Mongo. Con un
corte de 8 minutos, Mongo habría vuelto al principio de una espera de 160 s. El backoff crece
hasta 5 min, así que el castigo puede llegar a ser de **5 minutos extra**.

Lo que la sonda mala añade **siempre**, haya suerte o no:
- **Reinicios sincronizados:** los dos pods mueren a la vez, porque miran la misma dependencia.
  Nunca queda uno en pie.
- **Se pierde lo que estaba en memoria:** peticiones en curso, conexiones, cachés. En un
  servicio que tarda en arrancar (una JVM, una caché que se calienta) es mucho más caro.
- **Ruido que despista:** `CrashLoopBackOff` y `RESTARTS 5` llevan a buscar un fallo en el
  código de Clientes, que no tiene ninguno.

Es un **fallo en cascada**: una sonda mal diseñada **convierte** un problema de la base de
datos en un problema de Clientes, y lo **alarga**. La solución es exactamente lo que ya tiene
NubeBank: la dependencia va en readiness, nunca en liveness.

> 🎛️ En la [portada interactiva del curso](https://claude.ai/artifact/Yahq2o8uHrDB4jpAaCMYBx#turno-01) (fuente: [portada.html](portada.html)) hay un simulador de este experimento:
> mueve la duración del corte y compara los dos diseños.

**Explícaselo a alguien de negocio:** *"El sistema confundió 'el almacén está cerrado' con
'el empleado está muerto', y mandó a casa a todos los empleados a la vez. Cuando el almacén
abrió, los empleados todavía estaban volviendo."*
</details>

---

## 🏛️ Decisión de arquitecto

> **¿Debe la *readiness* comprobar la base de datos?**

NubeBank dice que **sí**: si Mongo no responde, el pod sale del Service. Pero hay una
alternativa defendible, y en el laboratorio has visto su coste.

| | **A · Readiness comprueba la BD** (NubeBank hoy) | **B · Readiness solo comprueba el propio proceso** |
|---|---|---|
| BD caída | Todos los pods `0/1`. El Service queda **vacío** y el gateway da `502` sin explicación | Los pods siguen en el Service y responden un `503` **propio**, con un mensaje claro y un `X-Request-Id` |
| Endpoints que no usan la BD | También caen (el pod entero está fuera) | Siguen funcionando |
| Si solo **un** pod pierde la BD (red rota en un nodo) | ✅ Brillante: ese pod sale y los demás atienden | ❌ Ese pod sigue recibiendo tráfico y falla |
| Observabilidad | El error aparece en el gateway, lejos de la causa | El error aparece en el servicio, con su causa |

No hay respuesta única. La heurística que usan muchos equipos es esta: **readiness comprueba
dependencias que pueden fallar en un pod y no en otros**. Cuando la dependencia es compartida
y cae para todos, sacar a todos del Service solo convierte un error explicable en uno mudo.

✍️ **Para tu cuaderno:** ¿qué elegirías para *Cuentas*, donde un saldo mal leído es grave?
¿Y para *Notificaciones*, que solo tiene 1 réplica? Escribe la decisión, la alternativa y qué sacrificas.

---

## 📜 Historia de guerra: el segundo que faltaba

En el YAML de clientes hay una línea con historia:

```yaml
timeoutSeconds: 4              # el ping a Mongo puede tardar hasta 3 s (default: 1 s)
```

Por defecto, Kubernetes da **1 segundo** a cada sonda para responder. El `ping` a Mongo, bajo
carga o justo después de reconectar, puede tardar más. El resultado es un pod que **entra y
sale del Service sin motivo aparente**: la sonda corta antes de que llegue la respuesta, la
cuenta como fallo y, tras 2 fallos, saca el pod. Los logs del servicio no muestran ningún
error, porque para él la petición terminó bien, solo que tarde.

**Lección:** una sonda tiene **cuatro números** (`periodSeconds`, `timeoutSeconds`,
`failureThreshold` y `successThreshold`), y los valores por defecto no conocen tu sistema.
Ajustarlos es diseño, no burocracia.

---

## ✅ Compruébate

<details><summary>1. Un pod aparece como <code>0/1 Running</code> con 0 reinicios. ¿Qué sonda está fallando y qué consecuencia tiene?</summary>

La **readiness**. El contenedor corre (Running) y no se ha reiniciado, así que la liveness
está bien, pero el pod **no recibe tráfico**: está fuera de los endpoints del Service.
</details>

<details><summary>2. Un pod tiene <code>RESTARTS 14</code> y estado <code>CrashLoopBackOff</code>. ¿Qué dos comandos ejecutas primero?</summary>

`oc logs <pod> --previous` (los logs del contenedor **que murió**, porque los actuales
pueden estar vacíos) y `oc describe pod <pod>` (los *Events*: OOMKilled, liveness
fallida, imagen que no existe…).
</details>

<details><summary>3. Borras un pod y aparece otro. ¿Quién lo creó exactamente, y por qué no lo creó el Deployment?</summary>

El **ReplicaSet**. El Deployment gestiona *versiones* (crea un ReplicaSet por cada versión
de la plantilla); el ReplicaSet gestiona *cantidad* (mantiene N copias de esa versión).
</details>

<details><summary>4. ¿Por qué la startupProbe usa <code>/salud/vivo</code> y no <code>/salud/listo</code>?</summary>

Porque startup solo pregunta "¿ya arrancó el proceso?". Si usara `/salud/listo` y Mongo
estuviera caído, el pod nunca terminaría de arrancar y, tras 30 fallos, se reiniciaría: el
mismo error del ticket NB-0117 por otro camino.
</details>

<details><summary>5. Te piden poner "el estado de Kafka" en la liveness de Transferencias. ¿Qué respondes?</summary>

Que no: reiniciar Transferencias no arregla Kafka y reiniciaría todas las réplicas a la vez.
Si Transferencias no puede trabajar sin Kafka, eso va en readiness (y aun así hay que leer
la *Decisión de arquitecto*). Además, Transferencias usa **outbox** (turno 07), así que
puede seguir aceptando transferencias con Kafka caído: no debería dejar de estar listo.
</details>

---

## ✍️ Tu entrada del cuaderno

Copia la plantilla de [cuaderno.md](cuaderno.md) y responde:
**"Diseño de sondas para los 6 servicios de NubeBank"**. Para cada servicio, decide qué
comprueba su liveness y qué su readiness, y justifica **uno** de los casos difíciles
(Notificaciones con 1 réplica, o Transferencias con su outbox).

## 🔭 Profundiza

- Código de las sondas de todos los servicios: busca `/salud/listo` en `servicios/*/src/server.js`
  y compara. ¿Son todas iguales? ¿Deberían serlo?
- [Kubernetes: Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- Siguiente turno → **02 · Cambiar sin apagar**: por qué existe ese `preStop: sleep 5` que
  has visto al borrar el pod, y cómo medir que un despliegue no pierde ni una petición.

# Turno 02 · Cambiar sin apagar

[← Mapa del curso](README.md) · Duración: ~100 min · Piezas: `cuentas`, maqueta `eco` en `labs`, `carga.js`, PDB, HPA

---

## 🚨 Incidente

> **Ticket NB-0208 · Prioridad media · Abierto por: equipo de Plataforma**
> *"Cada vez que desplegamos una versión nueva de Cuentas, la prueba de carga registra
> unos pocos `503`. Son poquísimos: **10 de 127.391** peticiones en el último ensayo
> (0,008 %). El equipo de negocio pregunta si podemos desplegar en horario de oficina o
> tenemos que seguir haciéndolo a las 3 de la mañana. Y alguien propone 'apagar y
> encender, que es más simple'."*

Esos números son **reales**: los midió este laboratorio antes de la fase de resiliencia (están
en el README del repositorio). Diez errores en 127.391 parecen nada. Pero en un banco, cada
uno es un cliente que vio *"Error"* al consultar su saldo o, peor, al confirmar un pago.
Y si cada despliegue los produce, el equipo dejará de desplegar de día. Y un equipo que no
puede desplegar de día despliega poco y con miedo.

Al terminar este turno sabrás de dónde salen esos diez errores, por qué **no** vienen de
un fallo en el código y qué línea de YAML los hizo desaparecer.

## 🎯 Al terminar sabrás

- Qué hacen **Deployment**, **ReplicaSet** y **Service** durante una actualización, y qué es
  un **EndpointSlice**.
- Cómo funciona un **rolling update** y qué significan `maxSurge` y `maxUnavailable`.
- La **carrera** que ocurre cuando un pod se apaga, y por qué `preStop: sleep 5` la gana.
- Para qué sirve un **PodDisruptionBudget** y en qué se diferencia de un despliegue.
- Cómo decide un **HPA** cuántas réplicas quiere, y por qué Argo CD no debe tocar ese número.
- A **medir** un experimento con un control, para no culpar a la pieza equivocada.

---

## 🧠 La idea

### 1. El Service: un número de teléfono que no cambia

En el turno 01 viste que los pods son desechables: nombre e IP nuevos cada vez. Entonces,
¿cómo encuentra el gateway a `cuentas` si sus pods cambian a cada rato?

Con un **Service**. Es como el **número de la centralita** de una empresa: tú siempre marcas
el mismo número y la centralita te pasa con alguien que esté disponible. Los empleados
entran y salen, pero el número no cambia.

Detrás de cada Service hay una lista viva de "empleados disponibles": el **EndpointSlice**.
Un controlador la mantiene al día:

- Un pod entra en la lista cuando su **readiness** pasa (turno 01).
- Sale cuando su readiness falla **o cuando empieza a apagarse**.

```
Service "cuentas" (cuentas.nubebank-dev.svc:8080)   ← el número fijo
   └── EndpointSlice cuentas-xxxxx                   ← la lista de quién atiende AHORA
         ├── 10.217.1.159  ready=true   cuentas-…-sj8gf
         └── 10.217.1.161  ready=true   cuentas-…-nd4ph
```

### 2. Rolling update: cambiar las ruedas sin parar el coche

Para pasar de la versión A a la B, Kubernetes no apaga todo y enciende lo nuevo. Hace un
**rolling update**: el Deployment crea un **ReplicaSet nuevo** (versión B) y va subiendo
sus réplicas mientras baja las del viejo (versión A). Dos números controlan el ritmo:

| Parámetro | Pregunta que responde | En NubeBank |
|---|---|---|
| `maxSurge` | ¿Cuántos pods **de más** puedo tener durante el cambio? | `1` |
| `maxUnavailable` | ¿Cuántos pods **de menos** (no listos) acepto durante el cambio? | `0` |

Con 2 réplicas, `maxSurge: 1` y `maxUnavailable: 0`, la secuencia es siempre esta:

```mermaid
flowchart LR
    S0["A A<br/>(2 listos)"] -->|"crea 1 B<br/>(surge)"| S1["A A B…<br/>B arrancando"]
    S1 -->|"B listo<br/>(readiness)"| S2["A A B"]
    S2 -->|"apaga 1 A"| S3["A B"]
    S3 -->|"crea otro B"| S4["A B B…"]
    S4 -->|"B listo"| S5["A B B"]
    S5 -->|"apaga el último A"| S6["B B<br/>(2 listos)"]
```

**Nunca hay menos de 2 pods listos.** Es más lento que apagar todo, y consume un pod más
de CPU y memoria durante el cambio (es lo que pagas por `maxSurge`), pero el servicio no se
interrumpe... en teoría.

### 3. La carrera: por qué un apagado limpio no basta

Cuando Kubernetes decide apagar un pod, ocurren **dos cosas a la vez**, sin orden garantizado:

```mermaid
sequenceDiagram
    participant K as Kubernetes
    participant P as Pod viejo
    participant E as EndpointSlice
    participant C as Clientes<br/>(router, gateway, ztunnel)
    K->>P: 1a. preStop y luego SIGTERM
    K->>E: 1b. quita al pod de la lista
    E-->>C: 2. "ese pod ya no está" (llega con retraso)
    Note over P: si se cierra YA...
    C->>P: 3. petición enviada con la lista vieja
    P--xC: ❌ conexión rechazada → 502/503
```

La rama **1b** no es instantánea. El cambio tiene que viajar del API server al controlador,
del controlador a cada cliente que tiene la lista en memoria, y cada cliente aplicarlo. Son
cientos de milisegundos, a veces segundos. Si el pod se cierra en la rama **1a** antes de que
termine **1b**, las peticiones que salen en ese hueco van a un pod que ya no escucha.

Fíjate en que el código **no tiene ningún fallo**: el apagado de Cuentas es correcto
(`server.close()` deja terminar las peticiones en curso). El problema es que siguen llegando
peticiones **nuevas** a un pod que ya cerró la puerta.

**La solución es casi ridícula:** que el pod **espere un poco antes de apagarse**. Durante
esa espera sigue atendiendo con normalidad, y la noticia de que se va llega a todos los
clientes. Cuando por fin cierra, ya nadie le envía nada. Eso es `preStop: sleep 5`.

> Analogía: un empleado que termina su turno no se levanta a mitad de una llamada y se va.
> Avisa a la centralita *"no me pases más llamadas"*, **espera unos minutos** a que la
> centralita deje de pasárselas, termina las que tiene y se va.

### 4. Interrupciones voluntarias: el PodDisruptionBudget

Un rolling update no es la única forma de que un pod se apague. Si hay que **actualizar el
nodo** (OpenShift, el sistema operativo), alguien hace `oc adm drain`: desaloja todos los
pods del nodo. Si desaloja los dos pods de Cuentas a la vez, el banco se queda sin Cuentas.

Un **PodDisruptionBudget (PDB)** es un acuerdo: *"de este servicio, como mínimo 1 pod tiene
que estar disponible"*. Cuando algo pide un **desalojo** (*eviction*), la API mira el PDB.
Si quitar ese pod lo deja por debajo del mínimo, responde **`429 Too Many Requests`** y el
pod se queda donde está. El que pidió el desalojo (por ejemplo, el drain) espera y reintenta.

Ojo, el PDB **solo protege de interrupciones voluntarias** pedidas por desalojo. No impide
un `oc delete pod`, ni que el nodo se quede sin memoria, ni que el pod se caiga solo.

### 5. El HPA: un termostato de réplicas

El **HorizontalPodAutoscaler** es otro termostato (turno 01), pero en vez de mantener un
número fijo de réplicas lo calcula:

```
réplicas deseadas = réplicas actuales × (uso de CPU actual / objetivo)
```

En NubeBank el objetivo es el **70 % del request** de CPU (100m, es decir, 70 milicores por
pod), con un mínimo de 2 réplicas y un máximo de 5. Sube rápido (hasta 2 pods cada 30 s) y
baja despacio (espera 2 minutos y quita 1 pod por minuto), para no hacer "serrucho".

---

## 📖 Lee el código real

[`servicios/cuentas/openshift/30-cuentas.yaml`](../servicios/cuentas/openshift/30-cuentas.yaml):

```yaml
spec:
  revisionHistoryLimit: 5                          # guarda 5 ReplicaSets viejos (para volver atrás)
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 }
  template:
    spec:
      terminationGracePeriodSeconds: 20            # tiempo máximo para apagarse; luego, SIGKILL
      containers:
        - name: cuentas
          # Fase 8: al apagarse, esperar 5 s ANTES de cerrar el servidor. En ese tiempo el
          # pod sale de los endpoints del Service y los clientes dejan de enviarle tráfico.
          # Sin esto, una actualización con tráfico produce errores 503 (lo medimos).
          lifecycle:
            preStop:
              exec: { command: ["sleep", "5"] }
```

[`servicios/cuentas/src/server.js`](../servicios/cuentas/src/server.js), el apagado ordenado que
llega **después** del `preStop`:

```js
process.on("SIGTERM", () => {
  log("info", "SIGTERM recibido: apagando ordenadamente");
  server.close(async () => {          // deja de aceptar conexiones y espera a las que hay
    await pool.end().catch(() => {}); // cierra las conexiones a PostgreSQL
    process.exit(0);
  });
```

> 🔢 **Haz la cuenta.** `preStop` (5 s) + apagado ordenado tienen que caber en
> `terminationGracePeriodSeconds` (20 s). ¿Qué pasa si una petición lenta tarda 18 s en
> terminar? ¿Y si `preStop` fuera `sleep 30`?

[`plataforma/06-resiliencia.yaml`](../plataforma/06-resiliencia.yaml), los PDB:

```yaml
kind: PodDisruptionBudget
metadata: { name: cuentas, namespace: nubebank-dev }
spec:
  minAvailable: 1
  selector: { matchLabels: { app.kubernetes.io/name: cuentas } }
```

Y la línea de Argo CD que hace que GitOps (turno 09) y el HPA no se peleen. Está en la
`Application` `nubebank-servicios`:

```yaml
ignoreDifferences:
  - { group: apps, kind: Deployment, name: cuentas, jsonPointers: ["/spec/replicas"] }
```

Sin ella, el HPA subiría Cuentas a 5 réplicas y Argo CD, al ver que Git dice 2, lo
**devolvería a 2** en cada sincronización. Dos termostatos con objetivos distintos sobre la
misma perilla.

---

## 🔬 Laboratorio

Vas a necesitar **tres terminales de PowerShell**. En cada una:

```powershell
$env:KUBECONFIG = "$HOME\.kube\crc-admin"; oc project nubebank-dev
```

> Este turno usa `node` para generar carga (`herramientas\carga.js`). Compruébalo con
> `node --version`.

### L1 · Anatomía de un despliegue (10 min)

```powershell
oc get deploy cuentas -o jsonpath='{.spec.strategy}{"\n"}'
oc get replicaset -l app.kubernetes.io/name=cuentas
oc get endpointslices -l kubernetes.io/service-name=cuentas
oc rollout history deploy/cuentas
```

🔮 Antes de ejecutarlo, predice: ¿cuántos ReplicaSets verás? ¿Cuántos con pods?

<details><summary>👀 Qué deberías ver y por qué</summary>

- **Varios ReplicaSets, y solo uno con pods** (`2 2 2`). Los demás (`0 0 0`) son versiones
  anteriores que el Deployment conserva para poder volver atrás: hasta 5
  (`revisionHistoryLimit`). `oc rollout undo deploy/cuentas` reactivaría el anterior. (No lo
  hagas aquí: Argo CD lo devolvería a lo que dice Git. Turno 09.)
- **Un EndpointSlice con 2 IPs**: las de los dos pods listos. Es la lista que consultan el
  gateway y el mesh para saber a dónde mandar el tráfico.
- **`CHANGE-CAUSE <none>`** en el historial: nadie anotó *por qué* cambió cada revisión. En
  NubeBank esa información vive en Git y en el pipeline, no en el clúster.
</details>

### L2 · Despliega con el banco en marcha (20 min) ⭐

Vas a reiniciar Cuentas (`oc rollout restart` crea un ReplicaSet nuevo, igual que un
despliegue de versión) mientras le llegan peticiones, y vas a contar los errores.

**Terminal 1** (la carga: 8 peticiones por segundo durante 90 s):

```powershell
$tok = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 eva.ejecutiva
$env:RITMO = "8"
node C:\Users\carlos\Claude\Openshift\nubebank\herramientas\carga.js $tok 90 4 /api/cuentas
```

**Terminal 2** (mira los pods):

```powershell
oc get pods -l app.kubernetes.io/name=cuentas -w
```

**Terminal 3** (cuando la terminal 1 lleve unos 20 s):

```powershell
oc rollout restart deploy/cuentas
oc rollout status deploy/cuentas
```

🔮 **Predice:** ¿cuántos errores? ¿En algún momento habrá 3 pods? ¿Y 1?

<details><summary>👀 Qué deberías ver y por qué</summary>

Resultado real de este laboratorio (reiniciando Cuentas **y** Transferencias):

```
16:03:28     41 ok     0 errores  p95 4 ms
16:03:33     40 ok     0 errores  p95 4 ms      ← reinicio de cuentas
16:03:39     40 ok     0 errores  p95 5 ms      ← reinicio de transferencias
16:03:44     40 ok     0 errores  p95 5 ms
...
RESUMEN: 720 OK, 0 errores (0.000 %) {}
```

- **0 errores.** Es el estado actual de NubeBank, con `preStop`.
- En la terminal 2 verás la secuencia del diagrama: aparece un pod nuevo (`0/1`), pasa a
  `1/1`, **entonces** uno viejo pasa a `Terminating`, y así otra vez. Habrá 3 pods un
  momento, nunca 1 listo.
- Los viejos tardan unos 5 s en desaparecer desde que pasan a `Terminating`: es el `sleep 5`.
- **Mira Argo CD** justo después (`oc get application nubebank-servicios -n openshift-gitops`):
  puede salir `Degraded` un minuto. Es el HPA, que dice *"did not receive metrics for
  targeted pods"*: los pods nuevos aún no tienen medidas de CPU. Se arregla solo. Una
  alerta que se dispara en cada despliegue y se apaga sola es ruido. El turno 08 trata de
  eso.
- **Argo CD no deshizo tu reinicio.** `rollout restart` añade una anotación con la hora a
  la plantilla, y Argo solo vigila los campos que vienen de Git. ¿Por qué se toleran
  campos que Git no conoce? Turno 09.
</details>

> 🧪 **Mini-experimento: quita el `RITMO`.** Repite la terminal 1 con
> `Remove-Item Env:RITMO` y 20 trabajadores (`... $tok 30 20 /api/cuentas`). ¿Qué códigos
> salen en el resumen?
>
> <details><summary>👀 Respuesta</summary>
>
> En este laboratorio, con 100 s de carga:
> `RESUMEN: 2036 OK, 524863 errores (99.614 %) {"429":524838,...}`. Es el **portero** del
> turno 00: 10 peticiones por segundo por IP, con ráfaga de 20. Sin `RITMO`, `carga.js`
> lanza miles por segundo y el gateway rechaza casi todo con `429`, **antes** de llegar a
> Cuentas. Es la defensa funcionando. Pero también una trampa al medir: si no lo sabes,
> crees que Cuentas está fallando. *Antes de medir un servicio, entiende todo lo que hay
> delante de él.*
> </details>

### L3 · Rómpelo: quita el `preStop` (25 min) ⭐

En el banco no puedes quitar el `preStop`: Argo CD lo volvería a poner en 3 minutos (*self-heal*).
Así que vas a usar una **maqueta**: un nginx con 2 réplicas, Service y Route propios, en tu
proyecto `labs`, donde nadie lo vigila. Empieza **sin** `preStop`.

```powershell
oc apply -n labs -f C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno02-maqueta.yaml
oc rollout status deploy/eco -n labs
curl.exe -sk -o NUL -w "%{http_code}`n" https://eco-labs.apps-crc.testing/
```

> Si el `curl` da `503` justo después de crearla, espera unos segundos: el router aún no
> ha cargado la Route nueva.

Vas a hacer **tres mediciones** de 60 s, cada una con el mismo patrón:

**Terminal 1** (carga sin tope directa a la maqueta, sin gateway, así que sin límite de `429`):

```powershell
Remove-Item Env:RITMO -ErrorAction SilentlyContinue
$env:GW = "https://eco-labs.apps-crc.testing"
node C:\Users\carlos\Claude\Openshift\nubebank\herramientas\carga.js sin-token 60 40 /
```

**Terminal 3** (a los ~15 s), según la medición:

| Medición | Qué haces en la terminal 3 | Qué pregunta responde |
|---|---|---|
| **A · sin `preStop`** | `oc rollout restart deploy/eco -n labs` | ¿Cuántos errores produce un despliegue sin `preStop`? |
| **B · con `preStop`** | Antes de la carga: `oc patch deploy/eco -n labs --patch-file C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno02-con-prestop.yaml` y `oc rollout status deploy/eco -n labs`. Durante la carga: `oc rollout restart deploy/eco -n labs` | ¿Los elimina el `preStop`? |
| **C · control** | `oc scale deploy/eco -n labs --replicas=3` (y al acabar, `--replicas=2`) | ¿Qué errores aparecen **sin que muera ningún pod**? |

🔮 **Predice** los tres resultados antes de empezar. Sobre todo el C: si no muere ningún
pod, ¿por qué iba a haber algún error?

<details><summary>👀 Qué deberías ver y por qué</summary>

Resultados reales de este laboratorio (cambian un poco de una vez a otra):

| Medición | Peticiones | Errores | Tipos |
|---|---|---|---|
| A · sin `preStop` | 247.138 | **43** | `502`: 9 · `timeout`: 12 · `conexion`: 22 |
| B · con `preStop` | 256.819 | **35** | `conexion`: 35 |
| C · control (escalar 2→3) | 253.202 | **6** | `conexion`: 6 |

Si te quedas solo con el total, la conclusión es *"el `preStop` casi no sirve: de 43 a 35"*.
**Sería una conclusión equivocada.** Mira los tipos:

- **Los `502` y los `timeout` desaparecen con el `preStop`.** Son la carrera de la idea 3: el
  router mandó peticiones a un nginx que ya se había cerrado (`502`) o que se cerró a mitad
  de respuesta (`timeout`).
- **Los errores de `conexion` aparecen incluso en el control**, donde no muere nadie. Su
  causa es otra: el router de OpenShift es un HAProxy que **se recarga** cada vez que
  cambia la lista de endpoints (aquí, cada 5 s como mucho: `RELOAD_INTERVAL=5s`). Al
  recargarse cierra las conexiones *keep-alive* que los 40 trabajadores tenían abiertas, y
  la siguiente petición por esa conexión falla. Un despliegue cambia la lista unas cuatro
  veces (entra un pod, sale otro, otra vez), así que salen unos cuatro "controles" de errores.
- Esos errores de conexión **dependen del cliente**. Los navegadores y muchas librerías
  HTTP reintentan solos una petición idempotente (un `GET`) si la conexión reutilizada se
  cierra antes de recibir nada. `carga.js` no reintenta, a propósito, para que lo veas.
- **¿Por qué en el banco (L2) salió 0?** El router **no** se recarga cuando reinicias
  Cuentas: Cuentas no tiene Route. El router solo ve al gateway, que no cambió. Y el
  gateway, cuando una conexión hacia Cuentas falla, **reintenta el `GET` en el otro pod**
  (`proxy_next_upstream`, activado por defecto en nginx). En el camino real hay más
  defensas que en la maqueta.

**La lección de arquitecto:** sin la medición C habrías atribuido al `preStop` un problema
que no es suyo, o habrías descartado una mejora que sí funciona. **Un experimento sin
control mide tu prejuicio, no el sistema.** Es la misma idea que el "control positivo" de
`verificar.sh`.

**Cómo volver:**

```powershell
oc delete -n labs -f C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno02-maqueta.yaml
Remove-Item Env:GW
```
</details>

### L4 · El presupuesto de interrupciones (15 min)

En CRC no puedes hacer `oc adm drain`: hay un solo nodo y lo vaciarías entero. Pero puedes
hacer lo que hace el drain pod a pod: pedir **desalojos**.

🔮 **Predice:** pides desalojar los dos pods de Cuentas seguidos. ¿Qué pasa con cada uno?

```powershell
oc get pdb cuentas
C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno02-desalojar.ps1 cuentas
oc get pdb cuentas
oc get pods -l app.kubernetes.io/name=cuentas
```

Espera unos 25 s y repítelo.

<details><summary>👀 Qué deberías ver y por qué</summary>

```
NAME      MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS
cuentas   1               N/A               1
16:04:59  desalojar cuentas-dcc7cd49b-55gnl -> aceptado
16:04:59  desalojar cuentas-dcc7cd49b-wdf6r -> RECHAZADO: Error from server (TooManyRequests):
          Cannot evict pod as it would violate the pod's disruption budget.
cuentas   1               N/A               0
cuentas-dcc7cd49b-55gnl   1/1   Terminating         0   83s
cuentas-dcc7cd49b-wdf6r   1/1   Running             0   86s
cuentas-dcc7cd49b-xw4mk   0/1   ContainerCreating   0   1s

Reintento a los 25 s:
16:05:25  desalojar cuentas-dcc7cd49b-wdf6r -> aceptado
16:05:25  desalojar cuentas-dcc7cd49b-xw4mk -> RECHAZADO ...
```

- **El primero se acepta y el segundo se rechaza.** Con 2 pods y `minAvailable: 1`, el
  presupuesto permite **una** interrupción (`ALLOWED DISRUPTIONS 1`). Tras la primera queda en 0.
- **25 s después, el pod nuevo ya está listo** y el presupuesto vuelve a 1: se acepta el
  siguiente. Así avanza un drain real, **al ritmo al que el servicio se recupera**.
- **Diferencia clave con el L2:** durante un desalojo **sí** hay un momento con un solo pod
  listo. El desalojo **quita primero y repone después**, mientras que el rolling update
  **pone primero y quita después** (`maxSurge`). El PDB no añade capacidad: solo impide
  quitar demasiada a la vez.
- Si borraras los dos pods a la vez con `oc delete pod -l app.kubernetes.io/name=cuentas`,
  **el PDB no lo impediría**, y Cuentas se quedaría unos segundos sin pods. Un `delete` no
  pide permiso; un desalojo, sí. El PDB protege de los procesos que **piden** desalojos
  (drain, actualizaciones del clúster), no de un administrador con prisa.
</details>

### L5 · Que el banco crezca solo: el HPA (20 min)

Para que el HPA reaccione hace falta mucha CPU, y el gateway no deja pasar más de 10
peticiones/s por IP. Así que esta vez entras **por la puerta de atrás**: `oc port-forward`
directo al Service de Cuentas.

**Terminal 1** (túnel; déjala abierta):

```powershell
oc port-forward svc/cuentas 18080:8080
```

**Terminal 2** (vigila el HPA):

```powershell
oc get hpa cuentas -w
```

**Terminal 3** (carga sin tope durante 150 s):

```powershell
$tok = C:\Users\carlos\Claude\Openshift\nubebank\herramientas\token-prueba.ps1 eva.ejecutiva
Remove-Item Env:RITMO -ErrorAction SilentlyContinue
$env:GW = "http://localhost:18080"
node C:\Users\carlos\Claude\Openshift\nubebank\herramientas\carga.js $tok 150 30 /api/cuentas
Remove-Item Env:GW
```

🔮 **Predice:** ¿hasta cuántas réplicas llegará? ¿Bajará la CPU media por debajo del 70 %
cuando haya más pods? ¿Cuánto tardará en volver a 2 cuando pare la carga?

<details><summary>👀 Qué deberías ver y por qué</summary>

```
16:06:32  cpu: 5%/70%    réplicas=2
16:06:47  cpu: 204%/70%  réplicas=2   (pods=4: ya los está creando)
16:07:02  cpu: 242%/70%  réplicas=4
16:07:33  cpu: 123%/70%  réplicas=5   ← el máximo
16:08:04  cpu: 99%/70%   réplicas=5   ← y no baja de ahí...
  (fin de la carga)
16:09:29  cpu: 4%/70%    réplicas=5
16:11:30  cpu: 4%/70%    réplicas=4   ← 2 min de espera, luego 1 pod por minuto
16:12:30  cpu: 3%/70%    réplicas=3
16:13:31  cpu: 3%/70%    réplicas=2
RESUMEN: 110781 OK, 0 errores
```

- **Sube rápido:** de 2 a 4 en unos 30 s y a 5 (`maxReplicas`) poco después. Es el
  `scaleUp` sin estabilización.
- **Se queda en 99 % aunque haya 5 pods.** Es la sorpresa del laboratorio. `oc port-forward`
  a un Service **elige un solo pod** y le manda todo por ese túnel. Los 3 pods nuevos no
  reciben nada: el que trabaja está al ~400 % y los demás al ~3 %, y la media sale 99 %. El
  HPA escala bien; **el reparto no existe**. Con tráfico real (gateway → Service → mesh),
  la carga se reparte entre todos. *El autoescalado solo sirve si el balanceo funciona.*
- **Baja despacio:** 2 minutos de estabilización y luego un pod por minuto. Volver a 2
  tardó unos 4,5 minutos. Es deliberado: si el pico vuelve, los pods siguen ahí.
- **0 errores** con 110.781 peticiones mientras se creaban pods. Los nuevos entraron en el
  EndpointSlice solo cuando su readiness pasó.
- `maxReplicas: 5` no es un capricho: Cuentas abre conexiones a **su** PostgreSQL. Si
  escalara a 50 pods, quien caería sería la base de datos. Y la cuota de `nubebank-dev`
  (`limits.cpu: 12`) también pone un techo.

**Cómo volver:** `Ctrl+C` en la terminal 1 (el túnel) y espera a que el HPA baje solo a 2.
</details>

**Explícaselo a alguien de negocio:** *"Cambiamos el sistema como se cambian los cajeros de
una sucursal: el nuevo se sienta antes de que el viejo se levante, y el viejo no se va hasta
que la fila ya no lo está mirando. Así el cliente nunca encuentra una ventanilla vacía."*

---

## 🏛️ Decisión de arquitecto

> **Durante un rolling update conviven la versión vieja y la nueva. ¿Qué pasa con la base de datos?**

Con `maxSurge: 1`, durante unos segundos **los pods A y los pods B atienden a la vez** y
**comparten la misma base de datos**. Si la versión B renombra la columna `saldo` a
`saldo_disponible`, los pods A empiezan a fallar en cuanto B migra el esquema.

| | **A · Rolling update + cambios compatibles** (*expand/contract*) | **B · `Recreate`: apagar todo, migrar, encender** |
|---|---|---|
| Corte de servicio | Ninguno | Sí: segundos o minutos, lo que tarde en arrancar |
| Cómo se cambia un esquema | En **varios despliegues**: 1) añadir la columna nueva y escribir en las dos; 2) leer de la nueva; 3) borrar la vieja | En uno solo |
| Volver atrás | Fácil: la versión anterior sigue entendiendo el esquema | Difícil: hay que deshacer la migración |
| Coste | Disciplina y más despliegues por cada cambio de datos | Ventana de mantenimiento: las 3 de la mañana |

Hay una tercera vía, **blue/green**: dos entornos completos y un cambio de tráfico de golpe.
No resuelve el problema de la base de datos si ambos entornos comparten la misma.

✍️ **Para tu cuaderno:** el ticket NB-0208 pregunta si se puede desplegar en horario de
oficina. Escribe tu respuesta para Cuentas: ¿A o B? ¿Qué regla le pondrías al equipo para
los cambios de esquema? ¿Qué sacrificas?

---

## 📜 Historia de guerra: los 10 errores que no eran un bug

El ticket del principio es real. En la fase de resiliencia de NubeBank se midió un rolling
restart de Cuentas y Transferencias con carga: **10 errores `503` de 127.391 peticiones**. El
código no tenía ningún fallo, los logs de los servicios no mostraban nada raro y las sondas
estaban bien. Lo que fallaba era el **orden** entre dos procesos que nadie controlaba: el pod
cerrándose y la lista de endpoints actualizándose.

El arreglo fueron **tres líneas de YAML** en cada Deployment:

```yaml
lifecycle:
  preStop:
    exec: { command: ["sleep", "5"] }
```

Más los PDB y un reintento seguro de Transferencias hacia Cuentas. Resultado medido con la
misma prueba: **0 errores de 105.347**. Está documentado en el README, *Paso 9: Resiliencia
y caos*.

**Lecciones:**

1. Un error de 0,008 % no se ve en un gráfico. Solo aparece si **mides** un despliegue con
   carga. La mayoría de los equipos nunca lo hace, y vive con esos errores pensando que son
   "cosas de la red".
2. El `sleep 5` es un **apaño honesto**: no sabe cuándo terminó de propagarse la lista; solo
   apuesta a que 5 s bastan. Kubernetes moderno añade la condición `terminating` en los
   EndpointSlices y algunos proxys ya la respetan. Pero el `preStop` sigue siendo la
   recomendación habitual, porque protege también frente a clientes que no conoces.
3. Como viste en el L3: la siguiente fuente de errores ya no está en tu pod, sino en
   **quien está delante** (el router). Un sistema se mejora quitando el cuello de botella de
   turno, y cada arreglo deja a la vista el siguiente.

---

## ✅ Compruébate

<details><summary>1. Tienes 4 réplicas, <code>maxSurge: 0</code> y <code>maxUnavailable: 1</code>. Describe el despliegue.</summary>

Kubernetes **no** crea pods de más. Primero apaga uno viejo (quedan 3 listos), crea uno
nuevo, espera a que esté listo, y repite. Ahorra recursos (nunca hay más de 4), pero durante
todo el despliegue se tiene un 25 % menos de capacidad. Con 1 sola réplica, esta
configuración significa **corte de servicio**.
</details>

<details><summary>2. ¿Por qué el <code>preStop</code> no sustituye al manejo de <code>SIGTERM</code> en el código?</summary>

Porque hacen cosas distintas. El `preStop` **retrasa** el apagado para que el pod deje de
recibir peticiones nuevas. El manejo de `SIGTERM` (`server.close()`, cerrar el pool de
PostgreSQL) **termina bien** las peticiones que ya estaban en curso y libera recursos. Sin el
segundo, el proceso muere a mitad de una petición. Sin el primero, le siguen llegando
peticiones después de cerrar.
</details>

<details><summary>3. Un PDB con <code>minAvailable: 2</code> en un servicio con 2 réplicas. ¿Qué pasa cuando alguien haga un drain del nodo?</summary>

Que el drain **se queda atascado para siempre**: `ALLOWED DISRUPTIONS` es 0, así que ningún
desalojo se acepta. Es un error clásico que bloquea las actualizaciones del clúster. El PDB
tiene que dejar margen: `minAvailable` menor que las réplicas, o `maxUnavailable: 1`.
</details>

<details><summary>4. ¿Por qué el HPA calcula el porcentaje sobre el <em>request</em> de CPU y no sobre el <em>limit</em>?</summary>

Porque el request es lo que el pod tiene **garantizado** y lo que el planificador usa para
repartir pods entre nodos. Por eso, en NubeBank, `70 %` significa 70 milicores (el 70 % de
100m). Si el request está mal puesto (muy bajo o muy alto), el HPA escala demasiado pronto o
demasiado tarde. Los requests son parte del diseño, no un trámite.
</details>

<details><summary>5. En el L5 había 5 pods y la CPU media seguía en 99 %. ¿Qué habría pasado sin <code>maxReplicas</code>?</summary>

El HPA habría seguido creando pods (99 % > 70 %) que **tampoco** recibirían tráfico, porque
el túnel va a un solo pod. Habría crecido hasta chocar con la cuota del proyecto, sin mejorar
nada. Es un caso real de *autoescalado que se alimenta de un síntoma*: el techo protege de
tus propios errores de medida.
</details>

---

## ✍️ Tu entrada del cuaderno

Copia la plantilla de [cuaderno.md](cuaderno.md) y responde:
**"Política de despliegue de NubeBank: ¿se puede desplegar en horario de oficina?"**.
Incluye: estrategia (rolling, recreate o blue/green), regla para cambios de esquema y qué
medición exigirías antes de decir "sí" al equipo de negocio (pista: el L2 y el L3).

## 🔭 Profundiza

- Compara `strategy`, `preStop` y `terminationGracePeriodSeconds` de los seis servicios y del
  gateway (`servicios/*/openshift/30-*.yaml`, `gateway/openshift/gateway.yaml`). ¿Hay alguno
  distinto? ¿Por qué Notificaciones, con 1 réplica, no tiene PDB?
- [Kubernetes: Deployments, rolling update](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#rolling-update-deployment)
  y [Pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination).
- [Kubernetes: Specifying a Disruption Budget](https://kubernetes.io/docs/tasks/run-application/configure-pdb/).
- Siguiente turno → **03 · El dinero no se evapora**: Cuentas se despliega sin cortes porque
  **no guarda estado**. ¿Y su base de datos, que sí lo guarda?

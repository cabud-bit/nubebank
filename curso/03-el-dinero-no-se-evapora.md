# Turno 03 · El dinero no se evapora

[← Mapa del curso](README.md) · Duración: ~110 min · Piezas: `postgresql-cuentas`, caja fuerte en `labs`, backups

---

## 🚨 Incidente

> **Ticket NB-0311 · Prioridad alta · Abierto por: Contraloría**
> *"La conciliación encontró una cuenta que no cuadra: **NB1169936082**. El saldo guardado
> es **$100**, pero si sumamos su libro de movimientos (un depósito de $900 y 21 retiros de
> $100), el saldo debería ser **−$1.200**. Es decir, el banco entregó **$1.300 más** de lo que
> descontó. Esa semana se reinició la base de datos de Cuentas. ¿Se corrompió el disco?"*

Esta cuenta existe en tu banco. La creó un experimento de la fase 2 del laboratorio, y la
vas a investigar en el L4 con datos reales. Antes de culpar al disco, necesitas entender
**qué guarda el disco, qué garantiza la base de datos y qué no garantiza ninguno de los dos**.

## 🎯 Al terminar sabrás

- La diferencia entre un servicio **sin estado** y uno **con estado**, y por qué casi todo el
  banco es de los primeros.
- Qué son un **PersistentVolume**, un **PersistentVolumeClaim** y una **StorageClass**, y qué
  pasa con los datos cuando borras cada cosa.
- Por qué las bases de datos usan **StatefulSet** y no Deployment, y qué es un **Service headless**.
- Qué significan las cuatro letras de **ACID** con ejemplos de dinero.
- Qué es una **condición de carrera** (*lost update*) y cómo la evita un `UPDATE` atómico.
- Por qué el dinero se guarda en `NUMERIC` y **nunca** en `float`.
- Por qué **un disco persistente no es un backup**, y cómo se demuestra que un backup sirve.

---

## 🧠 La idea

Este turno tiene muchos conceptos. Van en orden: cada uno se apoya en el anterior.

### 1. Sin estado y con estado

Un servicio **sin estado** (*stateless*) no recuerda nada entre una petición y la siguiente.
Todo lo que necesita saber llega en la petición (el token, el cuerpo) o lo pide a otro
sitio (la base de datos). Cuentas, Transferencias, Clientes y el gateway son así.

Un servicio **con estado** (*stateful*) **es** la memoria: si pierde lo que tiene guardado,
la información desaparece. PostgreSQL, MongoDB y Kafka son así.

> **Analogía:** los cajeros de una sucursal son *sin estado*. Si uno se va a almorzar,
> cualquier otro te atiende igual, porque ninguno guarda tu dinero en el bolsillo. La
> **bóveda** es *con estado*: no puedes "reemplazarla por otra" a media tarde.

Esta separación es la decisión que hace posible todo lo del turno 02. Cuentas se despliega
sin cortes, escala de 2 a 5 réplicas y se reinicia cuando quiere **porque no guarda nada**.
Toda la dificultad se concentra en un sitio pequeño y vigilado: las bases de datos.

```mermaid
flowchart LR
    subgraph SIN["Sin estado: se reemplazan libremente"]
        C1["cuentas-…-a"]
        C2["cuentas-…-b"]
        C3["cuentas-…-c (HPA)"]
    end
    subgraph CON["Con estado: identidad y disco propios"]
        PG[("postgresql-cuentas-0")]
        PVC[["PVC datos-postgresql-cuentas-0"]]
    end
    C1 & C2 & C3 -->|"Service postgresql-cuentas"| PG
    PG --- PVC
```

### 2. Dónde se escribe dentro de un contenedor

En el turno 01 viste que una imagen es de **solo lectura**. Cuando un contenedor escribe un
archivo, lo hace en una de estas tres capas:

| Dónde escribe | Cuánto dura | Ejemplo en NubeBank |
|---|---|---|
| **Capa escribible del contenedor** (por defecto) | Hasta que el contenedor se reinicia | `/tmp` de cualquier pod |
| **`emptyDir`** (volumen del pod) | Hasta que el **pod** se borra (sobrevive a reinicios del contenedor) | Disco del simulacro de restauración |
| **PersistentVolume** | Hasta que **alguien** decide borrarlo | `/var/lib/pgsql/data` de PostgreSQL |

Si PostgreSQL escribiera sus datos en la capa del contenedor, cada reinicio sería una base
de datos vacía. Lo vas a comprobar en el L2.

### 3. PV, PVC y StorageClass: el disco como un pedido

Kubernetes separa **quién necesita disco** de **quién lo fabrica**. Son tres objetos:

| Objeto | Quién lo crea | Qué dice | Analogía |
|---|---|---|---|
| **PersistentVolumeClaim (PVC)** | El equipo de la aplicación | *"Necesito 5 Gi que pueda escribir un nodo a la vez"* | El **pedido** de una caja de seguridad |
| **StorageClass** | El equipo de plataforma | *"Así se fabrican los discos aquí, con este proveedor y estas reglas"* | El **catálogo** del proveedor de cajas |
| **PersistentVolume (PV)** | El aprovisionador, solo (o un administrador) | *"Este es el disco concreto: está aquí y mide esto"* | La **caja** física, con su número |

El flujo se llama **aprovisionamiento dinámico**:

```mermaid
sequenceDiagram
    participant App as StatefulSet
    participant PVC as PVC (pedido)
    participant SC as StorageClass
    participant PV as PV (disco real)
    App->>PVC: necesito "datos", 5Gi, RWO
    Note over PVC: Pending (WaitForFirstConsumer:<br/>espera a saber en qué nodo va el pod)
    PVC->>SC: ¿quién fabrica discos?
    SC->>PV: el aprovisionador crea el disco
    PV-->>PVC: Bound (unidos 1 a 1)
    PVC-->>App: el pod monta el disco
```

Tres palabras de la StorageClass que tienes que dominar:

- **`accessModes`**: quién puede montar el disco a la vez.
  - `ReadWriteOnce` (RWO): lectura y escritura desde **un nodo**.
  - `ReadWriteOncePod` (RWOP): desde **un pod**.
  - `ReadWriteMany` (RWX): desde muchos nodos. Hace falta un almacenamiento compartido
    (NFS, CephFS) y **no** es lo que quiere una base de datos.
- **`reclaimPolicy`**: qué pasa con el disco cuando borras el PVC.
  - `Delete`: se borra también.
  - `Retain`: el PV queda en estado **`Released`**, con los datos dentro, hasta que un
    administrador decida qué hacer. En tu CRC es `Retain`. Lo verás en el L1.
- **`volumeBindingMode: WaitForFirstConsumer`**: no fabrica el disco hasta saber en qué nodo
  va a correr el pod. Así el disco se crea **donde** se va a usar.

### 4. StatefulSet: pods con nombre propio

Un Deployment trata a sus pods como **intercambiables**: nombres aleatorios, todos iguales,
ningún orden. Para una base de datos eso no sirve. Un **StatefulSet** da tres garantías:

1. **Identidad estable.** El pod se llama siempre `postgresql-cuentas-0`. Si se borra,
   vuelve **con el mismo nombre** (la IP sí cambia).
2. **Un disco por réplica, que sigue a su dueño.** Con `volumeClaimTemplates`, cada réplica
   recibe su propio PVC (`datos-postgresql-cuentas-0`, `-1`, ...). Cuando el pod `-0`
   renace, se monta **su** disco, no uno cualquiera.
3. **Orden.** Arranca `-0`, luego `-1`, luego `-2`, y se apaga al revés. Las bases
   replicadas lo necesitan: el primario tiene que estar antes que las réplicas.

Y una cuarta, por seguridad: **borrar el StatefulSet no borra sus PVC**
(`persistentVolumeClaimRetentionPolicy: Retain`, por defecto). Hay que borrarlos a mano.

Para que cada réplica tenga dirección propia, el StatefulSet usa un **Service headless**
(`clusterIP: None`). Un Service normal es una centralita que reparte llamadas (turno 02).
Uno headless es una **guía telefónica**: no reparte, te da el número directo de cada uno:

```
postgresql-cuentas-0.postgresql-cuentas-headless.nubebank-dev.svc.cluster.local
```

⚠️ **Lo que el StatefulSet NO hace:** replicar datos. Si escalas `postgresql-cuentas` a 3
réplicas, tienes **tres bases de datos vacías e independientes**, no una base con copias. La
replicación (primario, réplicas, *failover*) la hace PostgreSQL. Normalmente se configura con
un **Operador**, un programa que sabe administrar PostgreSQL. Lo verás en la Decisión.

> En NubeBank, MongoDB (Clientes) usa **Deployment + PVC + `strategy: Recreate`**, que
> también vale para **una** réplica: `Recreate` apaga el pod viejo antes de crear el nuevo,
> para que nunca haya dos MongoDB escribiendo sobre el mismo disco. Con un rolling update
> (turno 02), los dos convivirían unos segundos y podrían corromper los datos.

### 5. Una base de datos por servicio

Cuentas, Transferencias y Auditoría tienen **cada uno su PostgreSQL**, y Clientes su MongoDB.
Ninguno lee la base de otro: si Transferencias necesita un saldo, se lo **pide a Cuentas**
por HTTP (turno 00).

| Ventaja | Precio que pagas |
|---|---|
| Cada equipo cambia su esquema sin romper a nadie | No hay `JOIN` entre servicios |
| Un fallo en una base no tumba las demás | Una operación que toca dos servicios no cabe en **una** transacción (turno 04: sagas) |
| Cada servicio elige su motor (PostgreSQL para dinero, MongoDB para fichas de clientes) | Más bases que vigilar, respaldar y actualizar |

### 6. ACID: lo que la base de datos promete

Una **transacción** es un grupo de operaciones que la base trata como una sola:
`BEGIN` ... `COMMIT` (confirmar) o `ROLLBACK` (deshacer). Las bases relacionales prometen
cuatro cosas, **ACID**:

| Letra | Significa | En un retiro de $100 |
|---|---|---|
| **A**tomicidad | Todo o nada | Se descuenta el saldo **y** se anota el movimiento, o ninguna de las dos |
| **C**onsistencia | Nunca se viola una regla declarada | `CHECK (saldo >= 0)`: la base rechaza un saldo negativo aunque el código lo pida |
| a**I**slamiento | Las transacciones simultáneas no se pisan | Dos retiros a la vez no ven un saldo a medio cambiar |
| **D**urabilidad | Lo confirmado sobrevive a un corte | Tras el `COMMIT`, el retiro está en el disco (en el registro **WAL**) aunque se vaya la luz |

Fíjate en el reparto de trabajo: la **D** la cumple la base **con ayuda del PV**. Sin un disco
que sobreviva al pod, no hay durabilidad posible. Las otras tres no dependen del disco:
dependen de **cómo escribes el código**. Ahí está el incidente.

### 7. La condición de carrera: leer, pensar, escribir

Una **condición de carrera** ocurre cuando el resultado depende del orden en que se
intercalan dos operaciones simultáneas. La versión clásica con dinero es la
**actualización perdida** (*lost update*):

```mermaid
sequenceDiagram
    participant A as Retiro A ($100)
    participant DB as Saldo en la base
    participant B as Retiro B ($100)
    A->>DB: lee saldo
    DB-->>A: 900
    B->>DB: lee saldo
    DB-->>B: 900
    Note over A,B: los dos "piensan": 900 - 100 = 800
    A->>DB: escribe saldo = 800 ✅ entrega $100
    B->>DB: escribe saldo = 800 ✅ entrega $100
    Note over DB: Entregó $200 y el saldo bajó $100.<br/>Un retiro se "perdió".
```

Cada paso por separado es correcto. Cada transacción, también. El fallo está en que el código
calcula el saldo nuevo **con un dato que ya no es verdad** cuando lo escribe.

La solución de Cuentas es **no leer para luego escribir**: pedirle a la base que haga la
cuenta ella misma, en una sola sentencia **atómica**:

```sql
UPDATE cuentas SET saldo = saldo - 100
WHERE numero_cuenta = $1 AND saldo >= 100   -- la condición se comprueba al escribir
RETURNING saldo;
```

PostgreSQL **bloquea la fila** mientras la actualiza. Si llegan 20 retiros a la vez, entran
**de uno en uno** y cada uno ve el saldo real. Cuando el saldo ya no alcanza, `WHERE` no
encuentra la fila, el `UPDATE` afecta a 0 filas y Cuentas responde *"Saldo insuficiente"*.

> Hay otras soluciones válidas: `SELECT ... FOR UPDATE` (bloquear al leer), el aislamiento
> `SERIALIZABLE`, o una columna de versión (*bloqueo optimista*). Las cuatro resuelven lo
> mismo. Lo que **no** vale es leer, calcular en el código y escribir sin ninguna de ellas.

### 8. El dinero no es un número decimal cualquiera

Los ordenadores guardan los `float` en **binario**, y en binario `0,1` no tiene
representación exacta, igual que `1/3` no la tiene en decimal (0,3333...). Por eso:

```
float:    0.1 + 0.2  = 0.30000000000000004
numeric:  0.1 + 0.2  = 0.3
```

Para dinero se usa un **decimal exacto**: `NUMERIC(18,2)` en PostgreSQL (18 dígitos, 2
decimales). La otra opción habitual es guardar **enteros en la unidad mínima**, como
centavos. JavaScript tiene el mismo problema (`Number` es un `float`), así que Cuentas
valida los montos como texto y deja que PostgreSQL haga la aritmética.

### 9. El libro mayor y la conciliación

Cuentas guarda el dinero **dos veces**, a propósito:

- `cuentas.saldo`: el saldo actual, para responder rápido.
- `movimientos`: el **libro mayor** (*ledger*), con todos los movimientos. Es **append-only**:
  se inserta, **nunca** se edita ni se borra.

**Conciliar** es comprobar que las dos versiones coinciden:
`saldo = depósitos − retiros`. Si no coinciden, algo falló, y el libro dice **cuándo**. Es la
**contabilidad de doble entrada** de los bancos de toda la vida, aplicada a una base de datos.

### 10. Persistente no significa respaldado

El PV protege de **una** cosa: que el pod muera. Es **fiel**: guarda exactamente lo que la
base escribió, incluidos los errores. No protege de:

- un `DELETE` por error o un despliegue con un bug que borra datos;
- un ransomware que cifra el disco;
- la pérdida del nodo, del disco o del centro de datos.

Para eso hace falta un **backup**: una copia **en otro momento** (para volver a antes del
error) y **en otro lugar** (para sobrevivir a la pérdida del sitio). NubeBank hace un
`pg_dump` diario y lo restaura en un **simulacro**. El turno 11 lleva esto al extremo, con
copias inmutables fuera del clúster.

### 📚 Diccionario del turno

| Término | En una línea |
|---|---|
| **Stateless / stateful** | Servicio que no recuerda nada entre peticiones / servicio que **es** la memoria |
| **Capa escribible** | Lo que escribe un contenedor sin volumen; se pierde al reiniciarse |
| **`emptyDir`** | Volumen temporal del pod; dura lo que dura el pod |
| **PV** | Un disco concreto del clúster |
| **PVC** | El pedido de disco de una aplicación; se une 1 a 1 con un PV (`Bound`) |
| **StorageClass** | La receta para fabricar PV: proveedor, `reclaimPolicy`, modo de enlace |
| **Aprovisionamiento dinámico** | El PV se crea solo cuando aparece un PVC |
| **RWO / RWOP / RWX** | Un nodo / un pod / muchos nodos pueden escribir el disco |
| **`Retain` / `Delete`** | Al borrar el PVC, el disco se conserva (`Released`) / se borra |
| **StatefulSet** | Pods con nombre fijo, disco propio y orden de arranque |
| **`volumeClaimTemplates`** | Plantilla que crea un PVC por cada réplica del StatefulSet |
| **Service headless** | Service sin IP propia: da un DNS por pod en vez de repartir |
| **Operador** | Programa que administra una aplicación compleja (p. ej., PostgreSQL replicado) |
| **BD por servicio** | Cada microservicio es dueño único de sus datos |
| **Transacción** | Grupo de operaciones que se confirma (`COMMIT`) o deshace (`ROLLBACK`) entero |
| **ACID** | Atomicidad, Consistencia, aIslamiento, Durabilidad |
| **WAL** | *Write-Ahead Log*: el diario donde PostgreSQL apunta cada cambio antes de aplicarlo |
| **Condición de carrera** | Resultado que depende del orden en que se cruzan operaciones simultáneas |
| **Actualización perdida** | Dos escrituras basadas en la misma lectura; una pisa a la otra |
| **Bloqueo de fila** | PostgreSQL deja tocar una fila a una sola transacción a la vez |
| **`NUMERIC`** | Decimal exacto; el tipo correcto para dinero |
| **Libro mayor (*ledger*)** | Registro *append-only* de todos los movimientos |
| **Conciliación** | Comprobar que el saldo coincide con la suma del libro |
| **Backup lógico** | Copia de los **datos** (`pg_dump`), restaurable en otra base |
| **Simulacro de restauración** | Restaurar un backup de verdad para demostrar que sirve |

---

## 📖 Lee el código real

[`servicios/cuentas/openshift/10-postgresql-cuentas.yaml`](../servicios/cuentas/openshift/10-postgresql-cuentas.yaml):

```yaml
kind: Service
metadata: { name: postgresql-cuentas-headless }
spec:
  clusterIP: None                      # headless: un DNS por pod
---
kind: StatefulSet
metadata: { name: postgresql-cuentas }
spec:
  serviceName: postgresql-cuentas-headless
  replicas: 1                          # 1 réplica = SIN alta disponibilidad (ver Decisión)
  template:
    spec:
      terminationGracePeriodSeconds: 60   # PostgreSQL necesita tiempo para cerrar limpio
      containers:
        - name: postgresql
          volumeMounts:
            - { name: datos, mountPath: /var/lib/pgsql/data }
  volumeClaimTemplates:                # un PVC por réplica: datos-postgresql-cuentas-0
    - metadata: { name: datos }
      spec:
        accessModes: [ReadWriteOnce]
        resources: { requests: { storage: 5Gi } }
```

> 🔢 **Compara** `terminationGracePeriodSeconds: 60` con los 20 s de Cuentas (turno 02). ¿Qué
> le pasa a una base de datos que se apaga con `SIGKILL` a mitad de una escritura? (Pista:
> para eso existe el WAL. Arranca bien, pero tarda más en "recuperarse".)

[`servicios/cuentas/src/db.js`](../servicios/cuentas/src/db.js), las reglas de negocio que
viven **también** en la base:

```sql
saldo  NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (saldo >= 0),   -- decimal exacto, nunca negativo
...
clave_idempotencia  TEXT UNIQUE,     -- el mismo movimiento no se aplica dos veces (turno 04)
-- movimientos es "append-only": se inserta, nunca se edita ni se borra.
```

y el pool de conexiones, que conecta este turno con el anterior:

```js
// Ojo de arquitecto: max × réplicas debe caber en max_connections de PG
// (aquí 10 × 2 réplicas = 20, PG permite 100 por defecto).
max: Number(process.env.PG_POOL_MAX || 10),
```

[`servicios/cuentas/src/server.js`](../servicios/cuentas/src/server.js), el retiro seguro:

```js
const operacion = tipo === "DEPOSITO" ? "saldo + $2" : "saldo - $2";
const condicionSaldo = tipo === "RETIRO" ? "AND saldo >= $2" : "";
const upd = await c.query(
  `UPDATE cuentas SET saldo = ${operacion}
   WHERE numero_cuenta = $1 AND estado = 'ACTIVA' ${condicionSaldo}
   RETURNING id, saldo`, [numero, montoOk]);
```

Y, en el mismo archivo, protegido por `DEMO_INSEGURO` (apagado en tu banco), el
**antipatrón** de la fase 2: `SELECT saldo` → esperar 50 ms → `UPDATE ... SET saldo = <calculado>`.
Léelo. Es el sospechoso del incidente.

---

## 🔬 Laboratorio

```powershell
$env:KUBECONFIG = "$HOME\.kube\crc-admin"; oc project nubebank-dev
```

### L1 · Dónde vive el dinero (10 min)

```powershell
oc get statefulset,pvc
oc get storageclass
oc get pv -o custom-columns=PV:.metadata.name,ESTADO:.status.phase,PVC:.spec.claimRef.name,PROYECTO:.spec.claimRef.namespace
```

🔮 **Predice:** el PVC de Cuentas pidió 5 Gi. ¿Qué capacidad mostrará? ¿Habrá algún PV que no
esté `Bound`?

<details><summary>👀 Qué deberías ver y por qué</summary>

- **3 StatefulSets** (las tres PostgreSQL) y **5 PVC** en `nubebank-dev`: los tres
  `datos-postgresql-*-0` (creados por `volumeClaimTemplates`, por eso llevan el nombre del
  pod), `mongodb-clientes-datos` (declarado aparte en su YAML: MongoDB es un Deployment, que no
  tiene `volumeClaimTemplates`) y
  `backups-cuentas`.
- **Capacidad 159Gi, no 5Gi.** Sorpresa. La StorageClass de CRC
  (`crc-csi-hostpath-provisioner`) crea los discos como **carpetas** en el disco de la VM e
  informa del tamaño del disco entero. **No impone el límite**: la capacidad de un PVC es una
  promesa del proveedor, y este no la cumple. En un clúster real (discos en la nube, Ceph) los
  5 Gi serían 5 Gi de verdad.
- La StorageClass dice `RECLAIMPOLICY Retain`, `WaitForFirstConsumer` y
  `ALLOWVOLUMEEXPANSION false`. Esto último significa que si Cuentas se queda sin espacio,
  **no podrías agrandar el disco** en caliente. Tendrías que migrar los datos.
- **Varios PV `Released`** (en este laboratorio, 7): discos de proyectos que ya se borraron
  (`nubebank-simulacro`, `mongo-demo`...). Por `Retain`, siguen ahí con sus datos. Son
  **datos olvidados**. En un banco, un disco `Released` con datos de clientes es un hallazgo
  de auditoría: alguien tiene que decidir si se borra o se archiva.
</details>

### L2 · La caja fuerte: qué sobrevive (15 min)

Vas a crear **tu propia** PostgreSQL con un StatefulSet en el proyecto `labs`. Es la misma
imagen que usa el banco, pero aquí puedes romper lo que quieras.

```powershell
# 1. Una contraseña aleatoria en un Secret (nunca escrita en el YAML: turno 10)
$p = -join ((48..57) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
oc create secret generic cajafuerte -n labs --from-literal=password=$p

# 2. El StatefulSet, su Service headless y unos scripts de laboratorio
oc apply -n labs -f C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-cajafuerte.yaml
oc rollout status sts/cajafuerte -n labs
oc get pod,pvc -n labs -o wide
```

Escribe dos notas: una en `/tmp` (capa del contenedor) y otra en el disco persistente.
Luego **borra el pod**:

```powershell
oc exec -n labs cajafuerte-0 -- touch /tmp/nota-efimera /var/lib/pgsql/data/nota-persistente
oc delete pod cajafuerte-0 -n labs
oc wait --for=condition=Ready pod/cajafuerte-0 -n labs --timeout=120s
oc get pod -n labs -o wide
oc exec -n labs cajafuerte-0 -- ls /tmp/nota-efimera /var/lib/pgsql/data/nota-persistente
```

🔮 **Predice:** ¿cómo se llamará el pod nuevo? ¿Misma IP? ¿Qué notas sobreviven?

<details><summary>👀 Qué deberías ver y por qué</summary>

```
cajafuerte-0   1/1   Running   0   24s   10.217.1.199   ← antes
cajafuerte-0   1/1   Running   0   7s    10.217.1.200   ← después
/var/lib/pgsql/data/nota-persistente
ls: cannot access '/tmp/nota-efimera': No such file or directory
```

- **Mismo nombre (`cajafuerte-0`), IP distinta.** El nombre es la identidad estable del
  StatefulSet. La IP nunca lo es. Por eso nadie se conecta por IP: se conecta por DNS.
- **Sobrevive solo la nota del PV.** `/tmp` estaba en la capa escribible del contenedor
  viejo y murió con él.

Ahora, algo más drástico: **borra el StatefulSet entero** y vuelve a crearlo.

```powershell
oc delete sts cajafuerte -n labs
oc get pvc -n labs
oc apply -n labs -f C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-cajafuerte.yaml
oc rollout status sts/cajafuerte -n labs
oc exec -n labs cajafuerte-0 -- ls /var/lib/pgsql/data/nota-persistente
oc exec -n labs cajafuerte-0 -- getent hosts cajafuerte-0.cajafuerte.labs.svc.cluster.local
```

- El **PVC sigue ahí** después de borrar el StatefulSet, y el nuevo `cajafuerte-0` lo
  **reclama**: la nota sigue. Borrar la aplicación no borra los datos. Para eso hay que borrar
  el PVC a propósito.
- `getent` resuelve el **nombre directo del pod** gracias al Service headless. Así se
  encuentran entre sí el primario y las réplicas de una base replicada.
</details>

### L3 · Rómpelo: veinte retiros a la vez (20 min) ⭐

La caja fuerte trae un script, `carrera.sh`, que crea una cuenta con **$900** y lanza
**20 retiros de $100 al mismo tiempo**, cada uno en su propia conexión. Hay dos versiones:

- **`mala`**: hace lo que hacía el endpoint inseguro de la fase 2. Lee el saldo, espera 50 ms
  ("lógica de negocio") y escribe `saldo = leído − 100`.
- **`buena`**: hace lo que hace Cuentas. Un solo `UPDATE ... SET saldo = saldo − 100 WHERE saldo >= 100`.

Después de cada carrera, un "auditor" (`libro.sh`) concilia el saldo con el libro de movimientos.

🔮 **Predice** para cada versión: ¿cuántos retiros se entregan? ¿Con qué saldo queda la cuenta?
¿Cuadra?

```powershell
oc exec -n labs cajafuerte-0 -- bash /scripts/carrera.sh mala
oc exec -n labs cajafuerte-0 -- bash /scripts/carrera.sh mala
oc exec -n labs cajafuerte-0 -- bash /scripts/carrera.sh buena
```

<details><summary>👀 Qué deberías ver y por qué</summary>

```
== mala
retiros entregados: 20  ($2000.00)
saldo en la cuenta: $700.00
NO CUADRA: se entregaron $1800.00 más de lo que bajó el saldo

== buena
retiros entregados: 9  ($900.00)
saldo en la cuenta: $0.00
CUADRA: 900 - entregado = saldo
```

(Los números de la `mala` pueden variar un poco: dependen de cómo se crucen las conexiones.)

- **La mala entrega los 20 retiros ($2.000) desde una cuenta con $900**, y además el saldo
  solo baja $200. Casi todos leyeron "900" o "800" a la vez y escribieron lo mismo.
  **Nadie dio error.** Cada sentencia hizo exactamente lo que se le pidió.
- **La buena entrega exactamente 9** y rechaza 11. Los 20 llegaron a la vez, pero el bloqueo
  de fila los puso en fila india. Cada uno vio el saldo real.
- **Ni el PV, ni el StatefulSet, ni PostgreSQL fallaron.** La base cumplió ACID en las dos
  carreras. La diferencia está en **qué le pediste**.

Ahora intenta romper la regla de la base directamente:

```powershell
oc exec -n labs cajafuerte-0 -- psql -d cajafuerte -c "UPDATE cuentas SET saldo = saldo - 5000 WHERE id = 1"
```

```
ERROR:  new row for relation "cuentas" violates check constraint "cuentas_saldo_check"
```

La **C** de ACID: aunque el código pida un saldo negativo, la base lo rechaza. Es la última
línea de defensa. Pero fíjate: en la carrera `mala`, el saldo **nunca fue negativo**, así que
el `CHECK` no tuvo nada que objetar. Una regla solo protege de lo que dice.

Por último, el `float`:

```powershell
oc exec -n labs cajafuerte-0 -- bash /scripts/dinero.sh
```

```
 float: 0.1 + 0.2    | numeric: 0.1 + 0.2  →  0.30000000000000004 | 0.3
 float: diez veces 0.1                     →  0.9999999999999999  | 1.0
 float con 16 cifras                       →  9007199254740990    | 9007199254740993
```

Diez depósitos de 10 centavos dan **99,99999... centavos** en `float`. Y con números grandes,
el `float` ni siquiera conserva las unidades: perdió $3.
</details>

### L4 · El detective: la cuenta que no cuadra (15 min) ⭐

Vuelve al banco de verdad. Este script **solo lee** la base de Cuentas: busca cuentas cuyo
saldo guardado no coincide con la suma de su libro.

```powershell
C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-conciliar.ps1
```

🔮 **Predice:** tienes dos hipótesis. *(a)* el reinicio de la base corrompió el disco;
*(b)* un código con condición de carrera. ¿Qué buscarías en el libro de movimientos para
distinguirlas?

```powershell
C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-conciliar.ps1 -Cuenta NB1169936082
```

<details><summary>👀 Qué deberías ver y por qué</summary>

```
 numero_cuenta | saldo_guardado | saldo_segun_libro | movimientos
 NB1169936082  |         100.00 |          -1200.00 |          22

 id |   tipo   | monto  | saldo_resultante |      descripcion       | fecha
 23 | DEPOSITO | 900.00 |           900.00 |                        | 2026-11-30 21:35:53.227
 24 | RETIRO   | 100.00 |           800.00 | retiro INSEGURO (demo) | 2026-11-30 21:35:53.333
 25 | RETIRO   | 100.00 |           800.00 | retiro INSEGURO (demo) | 2026-11-30 21:35:53.349
 26 | RETIRO   | 100.00 |           800.00 | retiro INSEGURO (demo) | 2026-11-30 21:35:53.371
 27 | RETIRO   | 100.00 |           800.00 | retiro INSEGURO (demo) | 2026-11-30 21:35:53.378
 28 | RETIRO   | 100.00 |           700.00 | retiro INSEGURO (demo) | 2026-11-30 21:35:53.410
 ...
 56 | RETIRO   | 100.00 |           100.00 | Transferencia 6d41e920 a NB3511676349 | 2026-11-30 21:56:15.035
```

**La huella de la carrera:** cuatro retiros seguidos con el **mismo `saldo_resultante`
(800)**, separados por **milisegundos**. Cada uno creyó ser el único y calculó sobre el mismo
saldo leído. Un disco corrupto no deja ese patrón. Deja páginas ilegibles, errores de
*checksum* o filas que desaparecen, y PostgreSQL protestaría en sus logs.

**Veredicto:** hipótesis *(b)*. Es el experimento `retiros-inseguro` de la fase 2, tu
propio laboratorio. El reinicio de la base fue una **coincidencia en el tiempo**, y la
coincidencia en el tiempo es el sospechoso favorito de todos los equipos. Fíjate también en
el último movimiento (id 56): una transferencia **legítima**, hecha con el código bueno, 20
minutos después. El código bueno no puede arreglar un saldo que ya estaba mal: solo
garantiza no empeorarlo.

**Tres lecciones de arquitecto:**

1. **El libro te salvó.** Sin `movimientos` *append-only*, con `saldo_resultante` y fecha,
   solo sabrías que "el saldo está mal". Con él, sabes **cuándo**, **cómo** y **qué código**.
2. **La conciliación tiene que ser automática.** Esta cuenta lleva mal desde el 30 de
   noviembre y nadie lo vio hasta que lo buscaste. En un banco real, la conciliación corre
   cada noche y alerta (turno 08).
3. **No se "corrige" con un `UPDATE`.** Si alguien hiciera `UPDATE cuentas SET saldo = -1200`,
   el `CHECK` lo rechazaría. Y aunque no, borraría la evidencia. Se corrige con un
   **movimiento de ajuste** en el libro, autorizado y auditado. En contabilidad nunca se
   borra: se compensa.
</details>

### L5 · Un disco no es un backup (20 min)

De vuelta a la caja fuerte. Vas a hacer un respaldo, provocar un "despliegue con bug" que
borra el libro y comprobar quién te salva.

```powershell
oc exec -n labs cajafuerte-0 -- bash /scripts/libro.sh
oc exec -n labs cajafuerte-0 -- bash /scripts/respaldo.sh
oc exec -n labs cajafuerte-0 -- bash /scripts/accidente.sh
```

🔮 **Predice:** si ahora **borras el pod**, ¿vuelven los movimientos? Al fin y al cabo, el
pod nuevo arranca desde el disco...

```powershell
oc delete pod cajafuerte-0 -n labs
oc wait --for=condition=Ready pod/cajafuerte-0 -n labs --timeout=120s
oc exec -n labs cajafuerte-0 -- bash /scripts/libro.sh
oc exec -n labs cajafuerte-0 -- bash /scripts/restaurar.sh
```

<details><summary>👀 Qué deberías ver y por qué</summary>

```
filas borradas: DELETE 9
movimientos que quedan: 0
   (borras el pod)
retiros entregados: 0  ($0)
NO CUADRA: el saldo bajó $900.00 sin movimientos que lo expliquen
   (restaurar)
retiros entregados: 9  ($900.00)
CUADRA: 900 - entregado = saldo
```

- **Borrar el pod no arregla nada.** El PV guardó fielmente el `DELETE`: la **D** de ACID
  funcionando a la perfección para un error. La persistencia no distingue un dato bueno de un
  error confirmado.
- **El respaldo sí te salva**, porque es una copia de **otro momento**. `pg_restore` permite
  restaurar **una sola tabla** (`-t movimientos`): no hace falta volver atrás toda la base y
  perder lo bueno que pasó después.
- **La trampa:** `respaldo.sh` dejó el respaldo **en el mismo disco** que la base
  (`/var/lib/pgsql/data/respaldo.dump`). Si pierdes ese PV (un ransomware, un disco que muere
  o un `oc delete pvc` equivocado), pierdes la base **y** su respaldo a la vez. Un backup en
  el mismo sitio que los datos protege de los errores, no de los desastres.
</details>

Ahora el **simulacro real** del banco: restaurar el último backup nocturno de Cuentas en una
base **temporal** y compararla con producción. No toca la base de verdad.

```powershell
oc apply -f C:\Users\carlos\Claude\Openshift\nubebank\servicios\cuentas\openshift\50-simulacro-restauracion.yaml
oc wait pod/simulacro-restauracion --for=condition=Ready --timeout=180s
oc exec simulacro-restauracion -- bash -c 'ls -lh /backups; pg_restore --no-owner -d $POSTGRESQL_DATABASE $(ls -1t /backups/*.dump | head -1)'
oc exec simulacro-restauracion -- psql -d cuentas -c "SELECT count(*), sum(saldo) FROM cuentas"
oc exec postgresql-cuentas-0 -c postgresql -- psql -d cuentas -c "SELECT count(*), sum(saldo) FROM cuentas"
oc delete pod simulacro-restauracion
```

<details><summary>👀 Qué deberías ver y por qué</summary>

```
-rw-rw-r--. 335K Dec  7 14:05 cuentas-20261207-140507.dump
-rw-rw-r--. 338K Dec  8 14:55 cuentas-20261208-145540.dump
...
-rw-r--r--. 348K Dec 14 14:18 cuentas-20261214-141817.dump
 count |    sum             count |    sum
     9 | 210200.00              9 | 210200.00     ← simulacro = producción
```

- **El backup se restaura y coincide con producción** (si nadie movió dinero desde el último
  backup). Ahora sí puedes decir *"tenemos backups"*. Antes de restaurarlo, solo podías decir
  *"tenemos archivos"*.
- **Mira las horas.** El CronJob está programado para las **03:00**, pero los backups son de
  las **14:00-15:00**. A las 03:00 tu PC está apagado. Kubernetes lanza el backup pendiente
  al arrancar, cuando enciendes el CRC. Es la historia de guerra de este turno.
- Los backups viven en el PVC `backups-cuentas`, **en el mismo clúster**. Protegen del error,
  no del desastre. El turno 11 los saca a un almacenamiento S3 inmutable.
</details>

**Cómo volver** (borra la caja fuerte entera):

```powershell
oc delete -n labs -f C:\Users\carlos\Claude\Openshift\nubebank\curso\laboratorios\turno03-cajafuerte.yaml
oc delete pvc datos-cajafuerte-0 -n labs
oc delete secret cajafuerte -n labs
oc get pv -o custom-columns=PV:.metadata.name,ESTADO:.status.phase,PVC:.spec.claimRef.name | Select-String cajafuerte
```

El último comando te enseña el PV de la caja fuerte en estado `Released`: acabas de crear
otro disco olvidado, como los del L1. Bórralo tú con `oc delete pv <nombre>`, que para eso es
tuyo. En CRC, con `Retain`, la carpeta puede quedarse en el disco de la VM incluso después:
`Retain` significa que **nadie borra datos sin que una persona lo decida**.

**Explícaselo a alguien de negocio:** *"Las aplicaciones del banco son como los cajeros: se
cambian cuando haga falta, porque no guardan nada. El dinero vive en la bóveda, que tiene
tres protecciones distintas. Las reglas impiden operaciones imposibles, el libro mayor
registra todo lo que pasa y las copias nocturnas, que ensayamos, nos permiten volver atrás.
Ninguna de las tres sustituye a las otras."*

---

## 🏛️ Decisión de arquitecto

> **¿Dónde vive la base de datos de Cuentas en un banco real?**

Hoy es un StatefulSet hecho a mano con **1 réplica**. Si el nodo cae, Cuentas no funciona
hasta que el pod vuelve a arrancar. Para un laboratorio sirve; para un banco, no.

| | **A · StatefulSet a mano** (hoy) | **B · Operador en el clúster** (CloudNativePG, Crunchy) | **C · Base gestionada fuera** (servicio del proveedor de nube) |
|---|---|---|---|
| Alta disponibilidad | No: la escribes tú (difícil) | Sí: primario + réplicas + *failover* automático | Sí, del proveedor |
| Backups y restauración a un punto en el tiempo | `pg_dump` diario: hasta **24 h de pérdida** | Continuos (WAL a S3): **segundos** de pérdida | Incluidos |
| Portabilidad (CRC, nube, otro sitio) | Total | Total: el operador viaja con el clúster | Atada a un proveedor |
| Quién la opera | Tú, en todo | El operador hace lo rutinario; tú decides | El proveedor; tú ves menos |
| Coste | Bajo en dinero, alto en riesgo | Medio | Alto, y crece con el uso |

✍️ **Para tu cuaderno:** elige para Cuentas. Ten en cuenta la regla de NubeBank de **no atarse
a un clúster ni a un proveedor**, y que el proyecto final (turno 14) es levantar un **segundo
sitio**. ¿Qué opción hace más fácil tener la base en dos sitios? ¿Qué sacrificas?

---

## 📜 Historia de guerra: el backup de las 3 de la mañana

El 4 de diciembre, el backup de Cuentas falló **tres veces seguidas** en un minuto. Primero,
*"could not translate host name"*. Después, *"server closed the connection unexpectedly"*.

**Qué pasó:** el CronJob está programado a las 03:00, pero a esa hora el PC del laboratorio
estaba apagado. Al encenderlo, Kubernetes vio un backup **pendiente** y lo lanzó
**inmediatamente**, cuando el clúster acababa de arrancar: sin DNS todavía y sin PostgreSQL
listo. `backoffLimit: 2` permitía 3 intentos, y los tres se gastaron en un minuto.

**El arreglo** está en [`40-backup.yaml`](../servicios/cuentas/openshift/40-backup.yaml). Antes
de hacer el dump, el script espera hasta 5 minutos a que PostgreSQL responda (`pg_isready`),
y antes, a estar dentro del mesh. También borra los restos de un backup a medias
(`*.tmp`) y solo "publica" el archivo con `mv` cuando el dump terminó bien.

**Lecciones:**

1. **"Tenemos un CronJob de backup" no significa "tenemos backups".** Lo que importa es
   **cuándo fue el último backup que terminó bien**, y eso hay que vigilarlo con una alerta
   (turno 08). En tu clúster todavía quedan jobs `Failed` de días anteriores: compruébalo con
   `oc get jobs`.
2. **Los programas que arrancan "en frío" ven un mundo a medio construir.** Cualquier tarea
   que se lance al encender el sistema tiene que **esperar a sus dependencias**, no suponerlas.
3. **Un backup a medias es peor que ninguno**, si alguien lo restaura creyendo que está
   completo. El patrón `escribir en .tmp` → `mv` al final garantiza que un archivo `.dump`
   siempre está entero.

---

## ✅ Compruébate

<details><summary>1. Alguien convierte <code>postgresql-cuentas</code> en un Deployment con 2 réplicas y un único PVC RWO. ¿Qué pasa?</summary>

En CRC (un solo nodo) los dos pods montan el disco, porque RWO significa "un **nodo**", no
"un pod". Son **dos PostgreSQL escribiendo sobre los mismos archivos**: corrupción
garantizada. En un clúster con varios nodos, el segundo pod se quedaría en
`ContainerCreating` con un error *Multi-Attach*. Por eso las bases usan StatefulSet (un disco
por réplica) o `strategy: Recreate` con una réplica, como MongoDB. `ReadWriteOncePod` lo
impediría a nivel de pod.
</details>

<details><summary>2. ¿Por qué <code>CHECK (saldo >= 0)</code> no detectó el incidente NB-0311?</summary>

Porque el saldo **nunca fue negativo**: bajó de 900 a 100. Lo que se rompió fue la
**coherencia entre el saldo y el libro**, y esa regla no estaba declarada en ningún sitio.
Las restricciones solo protegen de lo que dicen. La coherencia saldo-libro se protege con el
`UPDATE` atómico (para que no ocurra) y con la conciliación (para detectarla si ocurre).
</details>

<details><summary>3. Escalas <code>postgresql-cuentas</code> a 3 réplicas. ¿Tienes alta disponibilidad?</summary>

No. Tienes tres PostgreSQL **independientes**: la `-0` con los datos y la `-1` y la `-2`
vacías, cada una con su PVC. Y el Service `postgresql-cuentas` repartiría las conexiones
entre las tres, así que Cuentas vería tres "verdades" distintas. La replicación la configura
PostgreSQL (o un operador), no el StatefulSet.
</details>

<details><summary>4. El HPA del turno 02 puede subir Cuentas a 5 réplicas, cada una con un pool de 10 conexiones. ¿Hay problema? ¿Y si alguien sube <code>maxReplicas</code> a 15?</summary>

Con 5: 5 × 10 = 50 conexiones, dentro de las **100** de `max_connections` (puedes verlo con
`oc exec postgresql-cuentas-0 -c postgresql -- psql -d cuentas -Atc "show max_connections"`).
Con 15: 150, y a partir de la conexión 101 PostgreSQL rechaza las nuevas. Justo en el pico
de tráfico, que es cuando el HPA escala, Cuentas empieza a fallar. **Escalar lo que no tiene
estado traslada la presión a lo que sí lo tiene.** El techo del HPA se calcula desde la base.
</details>

<details><summary>5. Ransomware cifra el disco de <code>postgresql-cuentas</code> hoy a las 13:00. ¿Cuánto dinero (en datos) pierdes con lo que hay hoy?</summary>

Todo lo ocurrido desde el último backup que **terminó bien**. Con el horario de las 03:00,
hasta ~24 horas, y más si hubo backups fallidos. Eso es el **RPO** (*Recovery Point
Objective*: cuántos datos aceptas perder). Además, si el ransomware alcanza también el PVC
`backups-cuentas` (mismo clúster), lo pierdes **todo**. El turno 11 trata justo de esto.
</details>

---

## ✍️ Tu entrada del cuaderno

Copia la plantilla de [cuaderno.md](cuaderno.md) y responde:
**"Dónde vive el dinero de NubeBank y cómo sabemos que está bien"**. Incluye: dónde ejecutarías
la base de Cuentas (A, B o C), cada cuánto conciliarías el saldo con el libro y qué RPO
aceptarías para el dinero de los clientes.

## 🔭 Profundiza

- Compara los dos PostgreSQL de Transferencias y Auditoría con el de Cuentas
  (`servicios/*/openshift/10-postgresql-*.yaml`) y el MongoDB de Clientes
  (`servicios/clientes/openshift/`). ¿Por qué uno es Deployment y los otros StatefulSet?
- [Kubernetes: Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
  y [StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/).
- [PostgreSQL: Transaction Isolation](https://www.postgresql.org/docs/15/transaction-iso.html):
  qué ve cada transacción en `READ COMMITTED` (el nivel por defecto) y en `SERIALIZABLE`.
- [CloudNativePG](https://cloudnative-pg.io/): un operador de PostgreSQL para Kubernetes. Lee
  cómo hace el *failover* y los backups continuos.
- Siguiente turno → **04 · Una transferencia, tres servicios**: una transacción ACID protege
  **una** base. ¿Cómo se mueve dinero entre dos cuentas cuando cada paso vive en un servicio
  distinto?

# De programador a arquitecto: 15 turnos de guardia en NubeBank

> Acabas de entrar como arquitecto en NubeBank. El banco ya funciona: 6 microservicios,
> 4 bases de datos, Kafka, Keycloak, Vault, mesh, GitOps, backups. Tu trabajo no es
> construirlo: es **entenderlo tan bien que puedas romperlo, arreglarlo y defender cada
> decisión delante de un comité**. Cada módulo es un turno de guardia que empieza con un
> incidente.

Todo el banco es ficticio y vive en tu CRC. Puedes romperlo: para eso está.

🗺️ **Portada interactiva** (plano del curso, progreso, simulador de sondas):
https://claude.ai/artifact/Yahq2o8uHrDB4jpAaCMYBx · fuente: [portada.html](portada.html)

---

## Cómo se aprende aquí

Cada turno sigue el mismo ciclo. Nunca leas la solución antes de **predecir**.

| Paso | Qué haces | Por qué |
|---|---|---|
| 🚨 **Incidente** | Lees el ticket que abre el turno | El concepto llega con un problema, no con una definición |
| 🧠 **La idea** | Una analogía + un diagrama | Para quedarte con el modelo mental, no con comandos |
| 🔮 **Predice** | Escribes qué crees que pasará, **antes** de ejecutar | Si aciertas, lo sabías; si fallas, aprendes el doble |
| 🔬 **Laboratorio** | Lo haces en tu banco | Práctico: comandos reales sobre piezas reales |
| 💥 **Rómpelo** | Fallas a propósito, con red de seguridad | Un sistema se entiende de verdad cuando falla |
| 🏛️ **Decisión de arquitecto** | Un dilema con dos salidas razonables | Un arquitecto elige y explica qué sacrifica |
| 📜 **Historia de guerra** | Un incidente **real** de este laboratorio | Lo que no sale en los libros |
| ✅ **Compruébate** | Preguntas con la respuesta escondida | Sabes que lo sabes |

Al terminar cada turno, escribe **una entrada** en tu [cuaderno de arquitecto](cuaderno.md):
la decisión, las alternativas y qué sacrificaste. Al final del curso, ese cuaderno es tu portafolio.

---

## Mapa del curso

```
 BLOQUE I · El banco por dentro           BLOQUE II · Confianza
 ──────────────────────────────────       ──────────────────────────────
 00 El mapa del banco                     05 ¿Quién eres?
 01 El proceso que se cura solo     ──►   06 Desconfía de todos
 02 Cambiar sin apagar                    07 Contado una sola vez
 03 El dinero no se evapora                            │
 04 Una transferencia, tres servicios                  ▼
 BLOQUE III · Operar                      BLOQUE IV · Sobrevivir
 ──────────────────────────────────       ──────────────────────────────
 08 Ver sin mirar                         11 Cuando todo falla
 09 Git manda                       ──►   12 Demostrarlo al auditor
 10 Secretos que no se escriben           13 Una IA que no puede robar
                                          14 PROYECTO: el segundo sitio
```

| # | Turno | Incidente que lo abre | Conceptos | Piezas del laboratorio | Estado |
|---|---|---|---|---|---|
| 00 | [**El mapa del banco**](00-el-mapa-del-banco.md) | "Un cliente dice que su transferencia desapareció" | Microservicio, gateway, `X-Request-Id`, trazabilidad, rastro en logs vs en datos | Consola → *Rastrear*, `token-prueba.ps1` | ✅ |
| 01 | [**El proceso que se cura solo**](01-el-proceso-que-se-cura-solo.md) | "Los clientes fallan en bucle cada noche" | Contenedor, imagen, Pod, estado deseado, sondas *liveness/readiness/startup* | `clientes`, `mongodb-clientes` | ✅ |
| 02 | [**Cambiar sin apagar**](02-cambiar-sin-apagar.md) | "Cada despliegue deja unos pocos 503" *(real)* | Deployment, ReplicaSet, Service, EndpointSlice, rolling update, `preStop`, PDB, HPA, medir con control | `carga.js`, maqueta `eco` en `labs` | ✅ |
| 03 | [**El dinero no se evapora**](03-el-dinero-no-se-evapora.md) | "Una cuenta no cuadra con su libro" *(real)* | Estado vs sin estado, PV/PVC/StorageClass, StatefulSet, Service headless, BD por servicio, ACID, condición de carrera, `NUMERIC`, libro mayor y conciliación, backup ≠ disco | caja fuerte en `labs`, `turno03-conciliar.ps1`, simulacro de restauración | ✅ |
| 04 | **Una transferencia, tres servicios** | "Se debitó pero no se acreditó" | Saga orquestada, compensación, idempotencia (`Idempotency-Key`), reintentos | `caos-transferencias.js` | 📝 |
| 05 | **¿Quién eres y qué puedes hacer?** | "admin.app no puede entrar al portal" *(real)* | OIDC, JWT, roles, autorización por propiedad, mínimo privilegio | Keycloak, jwt.io local | 📝 |
| 06 | **Desconfía de todos** | "Un pod intruso llegó a la base de datos" | NetworkPolicy, mTLS, *zero trust*, AuthorizationPolicy, control de admisión | mesh ambient, `probar-admision.sh` | 📝 |
| 07 | **Contado una sola vez** | "Auditoría tiene la transferencia dos veces" | Eventos vs llamadas, Kafka, particiones, *outbox*, consumidor idempotente, *lag* | Kafka, Auditoría | 📝 |
| 08 | **Ver sin mirar** | "La alerta crítica no se apaga y el banco está sano" *(real)* | Métricas, SLO, alertas, monitoreo sintético, bucles de retroalimentación | Consola, Prometheus | 📝 |
| 09 | **Git manda** | "Arreglé algo con `oc edit` y a los 3 min volvió" | CI/CD, Tekton, firma de imágenes, GitOps, *self-heal* | Tekton, Argo CD, cosign | 📝 |
| 10 | **Secretos que no se escriben** | "Hay una contraseña en un YAML de Git" | Vault, External Secrets, rotación sin corte, rotura de cristal | Vault, ESO | 📝 |
| 11 | **Cuando todo falla** | "Ransomware: borraron la BD de cuentas" | Backup lógico vs volumen, inmutabilidad, RPO/RTO, simulacros | Kasten, S3 con Object Lock | 📝 |
| 12 | **Demostrarlo ante el auditor** | "Llega la auditoría PCI-DSS el lunes" | Cumplimiento como código, excepciones justificadas, evidencia | Compliance Operator | 📝 |
| 13 | **Una IA que no puede robar** | "Un cliente le pidió al asistente los datos de otro" | Herramientas con el JWT del usuario, inyección de prompt, defensa en capas | Asistente + Ollama | 📝 |
| 14 | **PROYECTO: el segundo sitio** | "Se cayó el centro de datos principal" | DR, RPO/RTO reales, portabilidad, réplica, *runbook* | `instalar.sh` en 2 clústeres | 📝 |

✅ escrito y listo · 📝 pendiente

---

## Antes de cada turno

```powershell
# 1. El banco tiene que estar en pie (si el PC se suspendió, este script lo arregla)
C:\Users\carlos\Claude\Openshift\nubebank\herramientas\crc-arrancar.ps1

# 2. Credenciales de administrador del clúster para esta terminal
# (copia que crea crc-arrancar.ps1; NUNCA apuntes al ~/.crc/machines/crc/kubeconfig:
#  un "crc stop" en esta terminal lo vaciaría y el siguiente "crc start" fallaría)
$env:KUBECONFIG = "$HOME\.kube\crc-admin"
oc project nubebank-dev

# 3. ¿Todo verde? (Git Bash)
bash herramientas/verificar.sh
```

Y deja abierta la **consola de operación**: `https://api-nubebank-dev.apps-crc.testing/operaciones/`
(usuario `admin.app`). Es tu instrumental: en cada laboratorio verás en ella lo que rompes.

> ⚠️ **Sobre la red de seguridad.** Argo CD vigila el clúster y **deshace** cualquier cambio
> que no esté en Git (*self-heal*). Es bueno: si un experimento sale mal, el banco vuelve solo.
> Es malo: un experimento que cambia un Deployment puede revertirse antes de que lo observes.
> Cada laboratorio indica si choca con Argo y cómo evitarlo.

> ⚠️ Usamos el kubeconfig de **administrador** del clúster porque es tu laboratorio. En un
> banco real nadie trabaja así a diario. El turno 06 explica por qué y qué se hace en su lugar.

---

## Reglas del curso

1. **Predice por escrito.** Una línea en tu cuaderno antes de cada experimento.
2. **Un concepto se aprende cuando puedes explicarlo sin la palabra técnica.** Pruébalo con
   la sección *"Explícaselo a alguien de negocio"* de cada turno.
3. **Ninguna decisión es gratis.** Si no sabes qué sacrificaste, todavía no la entiendes.
4. **Rompe solo lo que sabes restaurar.** Cada *Rómpelo* trae su "cómo volver".

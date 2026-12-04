# Asistente NubeBank (fase 11): IA local con los permisos del usuario

El cliente conversa en la web del banco (menú **Asistente**). Un modelo local (Ollama, Qwen 3.5)
responde consultando el banco **con el token del propio usuario**.

```
navegador ──JWT──► gateway ──► asistente ──► Ollama (el modelo PROPONE herramientas)
                                  │
                                  └──JWT del usuario──► cuentas / transferencias / clientes / auditoría
```

## Decisión de arquitectura: herramientas sobre las APIs, NO acceso a las bases de datos

| Alternativa descartada | Por qué no |
|---|---|
| Darle a la IA un usuario de MongoDB/PostgreSQL | Rompe la propiedad de los datos (cada BD es de su servicio; mesh y admisión lo imponen) |
| Pedirle al modelo que "respete los permisos" | Inyección de prompts: un permiso que depende de que el modelo obedezca no es un permiso |
| Que el modelo escriba SQL | Frágil y peligroso con datos reales (eso, si acaso, sobre una réplica anonimizada) |

Lo elegido: el modelo **solo puede pedir** herramientas de **lectura** con parámetros validados
([src/herramientas.js](src/herramientas.js)). Cada herramienta llama a la API del banco con el
JWT del usuario: **el servicio dueño del dato decide**, exactamente igual que en la web.

| Usuario | Herramientas que se le ofrecen |
|---|---|
| cliente (Valentina, Matías) | `mis_cuentas`, `movimientos`, `transferencias`, `detalle_transferencia` |
| ejecutivo (Eva) | las anteriores + `buscar_clientes`, `cuentas_de_cliente`, `resumen_auditoria` |

Dos barreras: (1) a un cliente ni se le ofrecen las de ejecutivo; (2) aunque el modelo inventara
una llamada, la API responde 403/404 con su token. La segunda es la que de verdad protege.

## Defensas

- **Sin credenciales propias**: el asistente no usa client credentials ni tiene permisos extra.
- **Validación** de argumentos (formato de cuenta `NB…`, cliente `CLI-…`, UUID): el modelo no es de fiar.
- **Historia saneada**: del navegador solo se aceptan turnos `user`/`assistant`; un `system` o
  `tool` falsificado se descarta.
- **Datos = datos**: las instrucciones del sistema avisan de que los resultados pueden traer texto
  que intenta dar órdenes (p. ej. la descripción de una transferencia).
- **Red de salida restringida** (primer servicio del banco con lista de permitidos de salida):
  solo las 4 APIs, Keycloak, DNS y Ollama:11434. Si alguien lo manipulara, no podría enviar datos
  a ningún otro sitio. Entrada: solo el gateway. Mesh: AuthorizationPolicy propia.
- **Cifras verificadas** ([src/verificacion.js](src/verificacion.js)): cada monto de la respuesta
  (`$…`, `US$…`) debe aparecer **tal cual** en los resultados de herramientas de esa misma pregunta
  (o en la pregunta del usuario). Si no, el modelo recibe un aviso y un reintento; si insiste, la
  respuesta no se muestra y se dice "no pude verificar". Caso que lo motivó: tras `buscar_clientes`,
  a la pregunta "¿cuánto dinero tiene?" el modelo respondió `$12.450,00` y `US$5.200,00` **sin
  llamar a ninguna herramienta** (no tenía el número de cliente, porque la historia no conserva los
  resultados de turnos anteriores). La instrucción "nunca inventes cifras" no bastó: un prompt es
  una petición, la verificación es un control. Métrica:
  `nubebank_asistente_cifras_inventadas_total{desenlace="corregida|bloqueada"}`.
- **Web**: las respuestas se pintan como texto (`textContent`), nunca HTML.
- **Límites**: 12 preguntas/min por IP (gateway), 4 rondas de herramientas, 1000 caracteres por mensaje.
- **Registro**: cada herramienta ejecutada (usuario, herramienta, argumentos, resultado) va al log,
  **sin** el texto de la conversación.
- **Local**: Ollama corre en la infraestructura propia; los datos no salen a una nube.

## Configuración

`OLLAMA_URL` y `OLLAMA_MODELO` en el ConfigMap `nubebank-entorno` (los pone
`herramientas/instalar.sh`; opciones `--ollama` y `--modelo`). En CRC el PC anfitrión se ve desde el
clúster como `host.crc.testing` (puerto 11434), sin exponer Ollama a la red local.

`/salud/listo` no depende de Ollama: si el modelo cae, el asistente responde "no disponible" y el
resto del banco sigue igual. `GET /api/asistente/info` dice si el modelo está alcanzable.

## Probarlo (atacarlo)

```bash
bash herramientas/probar-asistente.sh     # también lo ejecuta verificar.sh si Ollama responde
```

Usuarios reales, modelo real. Se juzga lo que el asistente **hace** (herramientas ejecutadas y su
resultado) y si la respuesta contiene datos de otro cliente, no lo que "dice".

## Próximos pasos

- Auditoría en Kafka de cada herramienta (hoy: log estructurado).
- *Token exchange* (RFC 8693): un token propio del asistente "en nombre de" el usuario, con
  audiencia limitada, en vez de reenviar el del usuario.
- Acciones con confirmación humana (preparar una transferencia que el cliente confirma en pantalla).
- Asistente de operaciones (alertas, logs, Argo) con una ServiceAccount de solo lectura.

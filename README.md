# NubeBank 🏦 (banco ficticio)

Simulación de un banco con microservicios sobre OpenShift, construida paso a paso
para aprender arquitectura. Todos los datos son inventados.

## Estructura

```
nubebank/
├── plataforma/      # Lo que prepara el "terreno": proyectos, cuotas, permisos, redes
└── servicios/       # Un directorio por microservicio (clientes, cuentas, ...)
```

## Fases

| Fase | Estado | Qué se construye |
|------|--------|------------------|
| 1. Fundamentos   | ✅ | Proyecto `nubebank-dev`, cuotas, servicio **Clientes** |
| 2. Datos         | ⏳ | **Cuentas** sobre PostgreSQL |
| 3. Comunicación  | ⏳ | **Transferencias** + API Gateway |
| 4. Seguridad     | ⏳ | Auth (Keycloak), TLS, RBAC, NetworkPolicies |
| 5. Eventos       | ⏳ | Kafka, Notificaciones, Auditoría |
| 6. Operación     | ⏳ | Métricas, alertas, autoescalado |
| 7. DevOps        | ⏳ | Pipelines y GitOps |
| 8. Resiliencia   | ⏳ | Caos controlado, idempotencia |

## Paso 1: el proyecto

```powershell
oc apply -f plataforma/01-proyecto-dev.yaml
oc describe quota -n nubebank-dev
```

## Paso 2: servicio Clientes (Node.js + su propio MongoDB)

```powershell
cd servicios/clientes
oc project nubebank-dev
oc create secret generic mongodb-clientes-credenciales --from-literal=username=admin --from-literal=password=<ALEATORIA>
oc apply -f openshift/10-mongodb-clientes.yaml -f openshift/20-build.yaml
oc start-build clientes --from-dir=. --follow      # sin node_modules en la carpeta
oc apply -f openshift/30-clientes.yaml
```

Back-office: `https://clientes-nubebank-dev.apps-crc.testing`

| Método | Ruta | Qué hace |
|--------|------|----------|
| GET    | `/api/clientes?q=&estado=` | Listar / buscar |
| GET    | `/api/clientes/:id` | Por id o por N° cliente (`CLI-XXXXXXXX`) |
| POST   | `/api/clientes` | Alta (201; 409 si documento/email ya existen) |
| PATCH  | `/api/clientes/:id` | Modificar campos |
| DELETE | `/api/clientes/:id` | Baja lógica (estado `INACTIVO`) |
| GET    | `/salud/vivo`, `/salud/listo` | Liveness / readiness |

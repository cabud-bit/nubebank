# Servidor NubeBank: RHEL en Proxmox con CRC

Objetivo: una VM RHEL nueva → CRC → NubeBank instalado y **verificado**, sin pasos a mano
(salvo los dos que son tuyos: registrar RHEL y descargar el pull secret).

Acceso: **solo SSH**. No se abre ningún otro puerto; la consola, Argo, Kasten y el banco se
ven por un túnel SOCKS (ver §4).

## 1. La VM en Proxmox

| | Perfil `alumno` (CRC 20 GB) | Perfil `completo` (CRC 32 GB) |
|---|---|---|
| RAM | 26 GB | 38 GB |
| vCPU | 10 | 14 |
| Disco | 150 GB | 200 GB |

- **CPU type = `host`** (sin esto no hay virtualización anidada y CRC no arranca).
- En el **nodo** Proxmox, virtualización anidada activada (normalmente ya lo está):
  ```bash
  cat /sys/module/kvm_intel/parameters/nested     # Y o 1  (AMD: kvm_amd)
  # si sale N:
  echo "options kvm-intel nested=Y" > /etc/modprobe.d/kvm-intel.conf   # y reiniciar el nodo
  ```
- Dentro de RHEL, comprobar: `ls /dev/kvm` y `grep -cE 'vmx|svm' /proc/cpuinfo` (> 0).

## 2. Lo que haces tú (una vez)

```bash
sudo subscription-manager register            # suscripción de desarrollador (gratuita)
# Pull secret: https://console.redhat.com/openshift/create/local -> "Download pull secret"
# Cópialo al servidor (desde tu Windows):
#   scp $HOME\Downloads\pull-secret.txt admin@<servidor>:/tmp/
sudo install -m 600 /tmp/pull-secret.txt /root/pull-secret.txt && rm /tmp/pull-secret.txt
```

## 3. Instalar (un comando, repetible)

```bash
sudo dnf install -y ansible-core git
git clone https://github.com/cabud-bit/nubebank.git && cd nubebank/servidor
sudo ansible-playbook -i inventario.ini crc.yml                       # perfil alumno
sudo ansible-playbook -i inventario.ini crc.yml -e crc_perfil=completo
```

Comprueba el servidor (RHEL, KVM, RAM, disco, pull secret) **antes** de tocar nada; instala
CRC (versión fijada, sha256 verificado) con el usuario `crc`; ejecuta `herramientas/instalar.sh`
y repite `herramientas/verificar.sh` hasta verde. Repetirlo no cambia nada.

Después, trabajar en el servidor como el usuario `crc`:

```bash
sudo -iu crc
eval $(crc oc-env); export KUBECONFIG=~/.crc/machines/crc/kubeconfig
cd nubebank && bash herramientas/verificar.sh
```

### Llaves de Vault: sácalas del servidor

El instalador deja en `/home/crc/secretos/` las 5 llaves de Vault y las credenciales de
operador/emergencia. Cópialas a tu Windows y guárdalas aparte:

```powershell
scp -r admin@<servidor>:/home/crc/secretos $HOME\Claude\Openshift\secretos-servidor
```

(Para copiarlas, `admin` necesita leerlas: `sudo cp -r /home/crc/secretos /tmp/s && sudo chown -R admin /tmp/s`,
y borrar `/tmp/s` después.)

## 4. Acceso desde tu Windows: túnel SOCKS

```powershell
ssh -N -D 1080 admin@<servidor>
```

Navegador con ese proxy, en un perfil aparte (no toca tu navegador normal). Con SOCKS5 el
navegador resuelve los nombres **en el servidor**, donde CRC ya resuelve `*.apps-crc.testing`:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --proxy-server="socks5://127.0.0.1:1080" --user-data-dir="$env:TEMP\chrome-crc"
```

- Consola: https://console-openshift-console.apps-crc.testing
- Banco: https://api-nubebank-dev.apps-crc.testing
- Certificados autofirmados de CRC: aceptar el aviso.

`oc` desde Windows por el mismo túnel (opcional; si no, `oc` en el servidor):

```powershell
scp admin@<servidor>:/tmp/kubeconfig-crc $HOME\.kube\crc-servidor   # antes: sudo cp /home/crc/.crc/machines/crc/kubeconfig /tmp/kubeconfig-crc && sudo chown admin /tmp/kubeconfig-crc
$env:KUBECONFIG = "$HOME\.kube\crc-servidor"
oc config set-cluster (oc config view -o jsonpath='{.clusters[0].name}') --proxy-url=socks5://127.0.0.1:1080
oc get nodes
```

## 5. Tras reiniciar el servidor

CRC arranca solo (servicio `crc-arrancar`). **Vault arranca sellado** a propósito: abrirlo es
un acto tuyo, no del servidor (si el servidor pudiera abrirlo solo, quien robe el disco
tendría los secretos):

```bash
sudo -iu crc
eval $(crc oc-env); export KUBECONFIG=~/.crc/machines/crc/kubeconfig
cd nubebank && bash herramientas/instalar.sh abrir
```

## Notas

- RHEL 10: CRC está documentado para RHEL 9 y Fedora; RHEL 10 está **por probar** aquí.
  Plan B: RHEL 9 — pero su curl 7.76 no soporta bien `--aws-sigv4`, y la fase `kasten`
  lo usa para crear el bucket (habría que adaptarla).
- El usuario `crc` tiene sudo sin contraseña (lo exige `crc setup`). Es un servidor
  dedicado de laboratorio; no hay más usuarios ni puertos abiertos.
- La versión de CRC está fijada en `crc.yml` (`crc_version`). Subirla = cambiarla ahí,
  probar en un servidor y commitear.

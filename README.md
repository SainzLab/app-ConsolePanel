# Proxmox Out-of-Band Micro-Panel

Panel web super ringan untuk **akses console darurat** VM QEMU & LXC di Proxmox VE via noVNC.

- Tanpa database, tanpa background polling — API Proxmox hanya dipanggil saat halaman dibuka / tombol ditekan.
- Kredensial (API Token) hanya ada di server; browser cuma menerima tiket VNC sekali pakai.
- WebSocket bridge `browser ⇄ panel ⇄ Proxmox vncwebsocket` dengan auto-cleanup (tidak ada zombie connection).
- noVNC di-serve lokal dari `node_modules/@novnc/novnc` (tidak bergantung CDN untuk console).

## Struktur

```
server.js              Express + REST proxy + WebSocket bridge
public/index.html      Dashboard daftar VM/LXC
public/js/dashboard.js Logika dashboard
public/console.html    Halaman console noVNC
public/js/console.js   Logika RFB noVNC + kontrol power
.env.example           Contoh konfigurasi
Dockerfile             node:20-alpine
docker-compose.yml
```

## 1. Membuat API Token di Proxmox (hak akses minimal)

Jalankan di shell salah satu node Proxmox:

```bash
# 1. User khusus panel (realm pve, tanpa login shell)
pveum user add console@pve --comment "Out-of-band micro panel"

# 2. Role minimal
pveum role add ConsolePanel -privs "VM.Audit VM.Console VM.PowerMgmt"

# 3. Beri role ke user di path /vms (semua VM/CT). Bisa dipersempit ke /vms/100 dst.
pveum acl modify /vms --users console@pve --roles ConsolePanel

# 4. Buat token. --privsep 0 = token mewarisi hak akses user
pveum user token add console@pve micro-panel --privsep 0
```

Simpan nilai `value` yang muncul (hanya ditampilkan sekali) ke `PVE_TOKEN_SECRET`.
`PVE_TOKEN_ID` = `console@pve!micro-panel`.

> Jika ingin `--privsep 1`, ACL juga harus diberikan ke token:
> `pveum acl modify /vms --tokens 'console@pve!micro-panel' --roles ConsolePanel`

Via GUI: **Datacenter → Permissions → Users / Roles / API Tokens / Permissions** dengan langkah yang sama.

## 2. Menjalankan

### Docker (disarankan)

```bash
cp .env.example .env   # lalu edit
docker compose up -d --build
docker compose logs -f
```

Secara default port di-bind ke `127.0.0.1:3000` (untuk dipasang di belakang Nginx). Ubah di `docker-compose.yml` jika ingin akses langsung.

### Tanpa Docker

```bash
npm install
cp .env.example .env
npm start
```

Buka `http://<server>:3000`.

## 3. Endpoint

| Method | Path | Keterangan |
|---|---|---|
| GET  | `/api/resources` | Daftar VM & LXC (`cluster/resources?type=vm`) |
| GET  | `/api/status/:node/:type/:vmid` | Status 1 guest (nama, status) |
| POST | `/api/console/:node/:type/:vmid/ticket` | Minta tiket VNC (`vncproxy websocket=1`) |
| POST | `/api/power/:node/:type/:vmid/:action` | `start` \| `shutdown` \| `reboot` \| `stop` |
| WS   | `/ws/console/:node/:type/:vmid?port=&vncticket=` | Bridge ke `vncwebsocket` Proxmox |
| GET  | `/healthz` | Health check (tidak menyentuh Proxmox) |

## 4. Reverse Proxy Nginx (WebSocket + IP Whitelist)

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name console.example.com;

    ssl_certificate     /etc/letsencrypt/live/console.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/console.example.com/privkey.pem;

    # --- IP whitelist di level Nginx ---
    allow 203.0.113.10;       # IP kantor
    allow 10.8.0.0/24;        # VPN
    deny  all;

    # (Opsional) lapisan tambahan: basic auth
    # auth_basic           "Console Panel";
    # auth_basic_user_file /etc/nginx/.htpasswd;

    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        # PENTING: timpa (bukan append) agar header tidak bisa dipalsukan client
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /ws/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_upgrade;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout  3600s;
        proxy_send_timeout  3600s;
    }
}

server {
    listen 80;
    server_name console.example.com;
    return 301 https://$host$request_uri;
}
```

## 5. Catatan Keamanan

> **Panel ini tidak memiliki login sendiri.** Siapa pun yang bisa membuka URL-nya bisa membuka console & mematikan VM. Selalu lindungi dengan salah satu (sebaiknya beberapa): IP whitelist, VPN, basic auth / SSO di reverse proxy.

- `ALLOWED_IPS` dicek di Express (HTTP & upgrade WebSocket) dengan `trust proxy = true`, artinya IP diambil dari `X-Forwarded-For`. **Jangan expose port panel langsung ke internet** bila mengandalkan `ALLOWED_IPS`, karena header tersebut bisa dipalsukan; letakkan di belakang reverse proxy yang menimpa `X-Forwarded-For` (lihat contoh di atas).
- Gunakan token dengan role minimal (`VM.Audit`, `VM.Console`, `VM.PowerMgmt`) dan persempit path ACL bila perlu.
- Satu-satunya timer di server adalah ping keepalive per sesi console aktif (ke browser, bukan ke Proxmox) untuk mendeteksi koneksi half-open; timer otomatis dihapus saat sesi ditutup.
# app-ConsolePanel

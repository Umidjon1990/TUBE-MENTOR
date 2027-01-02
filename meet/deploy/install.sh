#!/usr/bin/env bash
# Zamonaviy Meet — media serverni (LiveKit + TURN + SSL) bitta buyruq bilan o'rnatish.
# Ubuntu 22.04/24.04, x86 yoki ARM. Root sifatida ishga tushiring:
#   curl -fsSL https://raw.githubusercontent.com/Umidjon1990/tube-mentor/meet-beta/meet/deploy/install.sh | bash -s meet.zamonaviytalim.uz turn.zamonaviytalim.uz
# Qayta ishga tushirsa bo'ladi: kalitlar saqlanib qoladi.
set -euo pipefail

MEET="${1:-}"
TURN="${2:-}"
DIR=/opt/zamonaviy-meet

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }

if [ -z "$MEET" ] || [ -z "$TURN" ]; then
  red "Ishlatish: bash install.sh <meet-domen> <turn-domen>"
  echo "Masalan:  bash install.sh meet.zamonaviytalim.uz turn.zamonaviytalim.uz"
  exit 1
fi
if [ "$(id -u)" != "0" ]; then red "Root sifatida ishga tushiring (sudo -i)"; exit 1; fi

step "1/5 Domenlar server IP manziliga yo'naltirilganini tekshirish"
apt-get update -qq && apt-get install -y -qq curl ca-certificates openssl dnsutils >/dev/null
MYIP="$(curl -4 -fsS https://api.ipify.org || curl -4 -fsS https://ifconfig.me)"
echo "Server IP: $MYIP"
for d in "$MEET" "$TURN"; do
  got="$(dig +short A "$d" @1.1.1.1 | tail -n1)"
  if [ "$got" != "$MYIP" ]; then
    red "✗ $d → '${got:-topilmadi}' (kerak: $MYIP)"
    echo "aHost DNS'da $d uchun A yozuvi: $MYIP qiling, 5–10 daqiqa kutib, qayta ishga tushiring."
    exit 1
  fi
  green "✓ $d → $MYIP"
done

step "2/5 Docker o'rnatish"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
systemctl enable --now docker >/dev/null
green "✓ Docker: $(docker --version)"

step "3/5 Konfiguratsiya fayllari"
mkdir -p "$DIR/caddy_data"
cd "$DIR"
if [ -f keys.env ]; then
  . ./keys.env
  echo "Mavjud kalitlar ishlatiladi."
else
  API_KEY="API$(openssl rand -hex 6)"
  API_SECRET="$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 44)"
  printf 'API_KEY=%s\nAPI_SECRET=%s\n' "$API_KEY" "$API_SECRET" > keys.env
  chmod 600 keys.env
fi

cat > livekit.yaml <<EOF
port: 7880
log_level: info
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 60000
  use_external_ip: true
  enable_loopback_candidate: false
turn:
  enabled: true
  domain: $TURN
  tls_port: 5349
  udp_port: 3478
  external_tls: true
room:
  empty_timeout: 300
  max_participants: 120
keys:
  $API_KEY: $API_SECRET
EOF

cat > caddy.yaml <<EOF
logging:
  logs:
    default:
      level: INFO
storage:
  module: file_system
  root: /data
apps:
  tls:
    certificates:
      automate:
        - $MEET
        - $TURN
  layer4:
    servers:
      main:
        listen: [":443"]
        routes:
          - match:
              - tls:
                  sni: ["$TURN"]
            handle:
              - handler: tls
              - handler: proxy
                upstreams:
                  - dial: ["localhost:5349"]
          - match:
              - tls:
                  sni: ["$MEET"]
            handle:
              - handler: tls
                connection_policies:
                  - alpn: ["http/1.1"]
              - handler: proxy
                upstreams:
                  - dial: ["localhost:7880"]
EOF

cat > docker-compose.yaml <<'EOF'
# Host tarmog'i: WebRTC UDP portlari to'g'ridan-to'g'ri ochiq bo'lishi uchun.
services:
  caddy:
    image: livekit/caddyl4
    command: run --config /etc/caddy.yaml --adapter yaml
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
    network_mode: host
    volumes:
      - ./caddy.yaml:/etc/caddy.yaml
      - ./caddy_data:/data
  livekit:
    image: livekit/livekit-server:latest
    command: --config /etc/livekit.yaml
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
    network_mode: host
    volumes:
      - ./livekit.yaml:/etc/livekit.yaml
EOF

# Ubuntu'ning ufw yoqilgan bo'lsa — kerakli portlarni ochamiz (yoqilmagan bo'lsa tegmaymiz).
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ufw allow 7881/tcp >/dev/null; ufw allow 3478/udp >/dev/null; ufw allow 50000:60000/udp >/dev/null
fi

# UDP buferlari — ko'p ishtirokchida paket yo'qolmasligi uchun.
cat > /etc/sysctl.d/99-zamonaviy-meet.conf <<'EOF'
net.core.rmem_max=5000000
net.core.wmem_max=5000000
EOF
sysctl --system >/dev/null

step "4/5 Ishga tushirish"
docker compose pull -q
docker compose up -d
green "✓ Konteynerlar ishga tushdi"

step "5/5 SSL sertifikat va ulanishni tekshirish (1–2 daqiqa)"
ok=""
for i in $(seq 1 40); do
  if curl -fsS --max-time 5 "https://$MEET" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
if [ -n "$ok" ]; then
  green "✓ https://$MEET ishlayapti"
else
  red "SSL hali tayyor emas. 80 va 443-portlar ochiqligini tekshiring. Jurnal: cd $DIR && docker compose logs caddy"
fi

# Kalitlar faylda ham saqlanadi va serverga kirganda eslatma chiqadi.
cat > /root/LIVEKIT-KALITLAR.txt <<EOF
Railway (zamonaviy-meet-beta) uchun:
LIVEKIT_URL=wss://$MEET
LIVEKIT_API_KEY=$API_KEY
LIVEKIT_API_SECRET=$API_SECRET
EOF
chmod 600 /root/LIVEKIT-KALITLAR.txt
cat > /etc/update-motd.d/99-zamonaviy-meet <<'MOTD'
#!/bin/sh
echo
echo "=== Zamonaviy Meet o'rnatildi. Kalitlarni ko'rish: cat /root/LIVEKIT-KALITLAR.txt ==="
echo
MOTD
chmod +x /etc/update-motd.d/99-zamonaviy-meet

cat <<EOF

================  TAYYOR  ================
Railway'dagi "meet" servisiga 3 ta o'zgaruvchini kiriting:

  LIVEKIT_URL         wss://$MEET
  LIVEKIT_API_KEY     $API_KEY
  LIVEKIT_API_SECRET  $API_SECRET

Kalitlar faylda saqlangan: $DIR/keys.env (hech kimga yubormang).
Hetzner Firewall ishlatsangiz, oching: TCP 22, 80, 443, 7881; UDP 3478, 50000-60000.
Jurnal: cd $DIR && docker compose logs -f livekit
==========================================
EOF

#!/usr/bin/env bash
# U-Meet video serverini himoyalash (Hetzner, Ubuntu). Bir marta ishga tushiriladi, qayta ishlatsa ham zarari yo'q.
#   curl -fsSL https://zamonaviy-meet-beta-production.up.railway.app/harden.sh | bash
# Nima qiladi:
#   1) fail2ban — parolni taxmin qilayotgan manzillarni 1 soatga bloklaydi
#   2) firewall (ufw) — faqat kerakli portlar ochiq qoladi
#   3) xavfsizlik yangilanishlari avtomatik o'rnatiladi
#   4) LiveKit va Caddy versiyasi hozirgi ishlayotganiga qotiriladi (o'zidan yangilanib buzilmaydi)
#   5) jurnal (log) fayllari diskni to'ldirmasligi uchun cheklanadi
# Diqqat: oxirida video server ~10 soniya qayta ishga tushadi — DARS YO'Q paytda ishga tushiring.
set -euo pipefail
green() { printf "\033[32m%s\033[0m\n" "$*"; }
red() { printf "\033[31m%s\033[0m\n" "$*"; }
step() { printf "\n\033[1;36m== %s\033[0m\n" "$*"; }

[ "$(id -u)" = "0" ] || { red "root sifatida ishga tushiring"; exit 1; }
DIR=/opt/zamonaviy-meet
[ -f "$DIR/docker-compose.yaml" ] || { red "$DIR topilmadi — avval install.sh o'rnatilgan bo'lishi kerak"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

step "1/5 Paketlar (fail2ban, ufw, avtomatik yangilanish)"
apt-get update -qq
apt-get install -y -qq fail2ban ufw unattended-upgrades >/dev/null
green "✓ O'rnatildi"

step "2/5 fail2ban: SSH parolini taxmin qilishdan himoya"
cat > /etc/fail2ban/jail.d/umeet.local <<'EOF'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban >/dev/null 2>&1
systemctl restart fail2ban
# SSH: kam urinish, tez uzish (parol bilan kirish saqlanadi).
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/99-umeet.conf <<'EOF'
MaxAuthTries 3
LoginGraceTime 30
EOF
(systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true)
green "✓ 5 ta xato urinishdan keyin manzil 1 soatga bloklanadi"

step "3/5 Firewall: faqat kerakli portlar"
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null          # SSH
ufw allow 80/tcp >/dev/null          # SSL sertifikat (Let's Encrypt)
ufw allow 443/tcp >/dev/null         # sayt + TURN/TLS
ufw allow 7881/tcp >/dev/null        # WebRTC TCP
ufw allow 3478/udp >/dev/null        # TURN UDP
ufw allow 50000:60000/udp >/dev/null # WebRTC UDP (video va ovoz)
ufw --force enable >/dev/null
green "✓ Ochiq: 22, 80, 443, 7881/tcp, 3478/udp, 50000-60000/udp"

step "4/5 Xavfsizlik yangilanishlari avtomatik"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
# Server o'zidan qayta yuklanmaydi (dars paytida uzilish bo'lmasin).
cat > /etc/apt/apt.conf.d/52umeet-no-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "false";
EOF
green "✓ Har kuni xavfsizlik yangilanishlari o'rnatiladi (avtomatik qayta yuklashsiz)"

step "5/5 Versiyani qotirish va jurnal cheklovi"
cd "$DIR"
cp docker-compose.yaml "docker-compose.yaml.bak-$(date +%Y%m%d%H%M%S)"
pin() {
  local svc="$1" img="$2"
  local id digest
  id=$(docker compose images -q "$svc" 2>/dev/null | head -1)
  digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "${id:-$img}" 2>/dev/null || true)
  if [ -n "$digest" ]; then
    sed -i "s#image: ${img}[^ ]*#image: ${digest}#" docker-compose.yaml
    green "✓ $svc → ${digest##*@}"
  else
    red "$svc versiyasini aniqlab bo'lmadi — o'zgartirilmadi"
  fi
}
pin livekit livekit/livekit-server
pin caddy livekit/caddyl4
# Jurnal: har bir konteyner uchun 3 × 20 MB dan oshmaydi.
if ! grep -q "max-size" docker-compose.yaml; then
  sed -i 's#^\(    restart: unless-stopped\)#\1\n    logging:\n      driver: json-file\n      options:\n        max-size: "20m"\n        max-file: "3"#' docker-compose.yaml
fi
docker compose config -q || { red "docker-compose.yaml xato — zaxira nusxadan tiklang"; exit 1; }
docker compose up -d
sleep 5
if curl -fsS --max-time 5 http://localhost:7880 >/dev/null; then green "✓ LiveKit ishlayapti"; else red "LiveKit javob bermadi: cd $DIR && docker compose logs --tail 50 livekit"; fi

printf "\n"
green "Tayyor! Server himoyalandi."
echo "Tekshirish:  fail2ban-client status sshd   |   ufw status   |   cd $DIR && docker compose ps"

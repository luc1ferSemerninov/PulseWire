#!/usr/bin/env bash
# Install or update pulsewire-host on a Linux VPS (Debian/Ubuntu, x86_64) as a
# systemd service.
#
#   ./scripts/deploy-host.sh <ssh-user>@<server-ip> [path/to/pulsewire-host] [ssh-key]
#
# The binary defaults to the Linux build from the latest successful CI run
# (GitHub Actions artifact "pulsewire-host-linux"). The SSH user needs sudo.
set -euo pipefail

TARGET="${1:?usage: deploy-host.sh user@ip [binary] [ssh-key]}"
BIN="${2:-}"
KEY="${3:-$HOME/.ssh/pulsewire_vps}"
IP="${TARGET#*@}"
SSH=(ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "$TARGET")

if [ -z "$BIN" ]; then
  TMP="$(mktemp -d)"
  RUN="$(gh run list -R luc1ferSemerninov/PulseWire --workflow build --status success -L 1 --json databaseId -q '.[0].databaseId')"
  gh run download "$RUN" -R luc1ferSemerninov/PulseWire -n pulsewire-host-linux -D "$TMP"
  BIN="$TMP/pulsewire-host"
fi

scp -i "$KEY" -q "$BIN" "$TARGET:/tmp/pulsewire-host"
"${SSH[@]}" "IP=$IP bash -s" <<'REMOTE'
set -e
id pulsewire >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin pulsewire
sudo install -d -m 755 /opt/pulsewire
sudo install -m 755 /tmp/pulsewire-host /opt/pulsewire/pulsewire-host
rm -f /tmp/pulsewire-host
sudo tee /etc/systemd/system/pulsewire-host.service >/dev/null <<UNIT
[Unit]
Description=PulseWire host (signalling, TURN, screen-share SFU)
After=network-online.target
Wants=network-online.target

[Service]
User=pulsewire
ExecStart=/opt/pulsewire/pulsewire-host --port 38475 --external-ip $IP
Restart=always
RestartSec=2
LimitNOFILE=65536
Environment=RUST_LOG=info,webrtc=warn,webrtc_ice=error,turn=warn
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable pulsewire-host >/dev/null
sudo systemctl restart pulsewire-host
sleep 2
systemctl is-active pulsewire-host
sudo journalctl -u pulsewire-host --no-pager -n 6
REMOTE
curl -s -m 5 "http://$IP:38475/health"; echo

#!/usr/bin/env bash
set -euo pipefail

echo "=== Zip OSWorld 2.1 Preflight ==="
ARCH="$(uname -m)"
echo "Arch: $ARCH"
if [ "$ARCH" != "x86_64" ]; then
  echo "ERROR: OSWorld 2.1 Ubuntu VM image requires x86_64 (found $ARCH)."
  exit 1
fi

if [ ! -e /dev/kvm ]; then
  echo "ERROR: /dev/kvm not found — hardware-accelerated QEMU VM boot is unavailable."
  exit 1
fi
ls -la /dev/kvm

echo "CPU cores: $(nproc)"
free -h
df -h /

AVAIL_GB="$(df -BG --output=avail / | tail -n 1 | tr -dc '0-9')"
if [ "${AVAIL_GB:-0}" -lt 65 ]; then
  echo "WARNING: Only ${AVAIL_GB} GB free on /. Recommended >= 65 GB for osworld-v2.1 qcow2 + gated assets."
fi

docker run --rm --cap-add=NET_ADMIN --device /dev/kvm alpine true
echo "DOCKER+NET_ADMIN+KVM OK"

for key in HF_TOKEN FIREWORKS_API_KEY DEEPSEEK_API_KEY; do
  if [ -n "${!key:-}" ]; then
    echo "Env $key: SET"
  else
    echo "Env $key: unset"
  fi
done
echo "=== PREFLIGHT PASSED ==="

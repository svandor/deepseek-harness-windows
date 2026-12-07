#!/usr/bin/env bash
# ============================================================================
#  install-systemd.sh — a tálca helyett: systemd --user unitok
#
#  A Windows-os tálca (`src\DshTray.cs`) Linuxon nem létezik; a feladatait ez a
#  négy unit veszi át:
#
#    dsh-harness.service   a háttér-GUI (dsh web), Restart=on-failure + lavina-védelem
#    dsh-proxy.service     a delegálási proxy (4123)
#    dsh-robot.service     a robot panel (4180) — a watchdog helyett
#    dsh-retune.service    + dsh-retune.timer: napi modell-újrahangoló
#
#  A `@REPO@`, `@NODE@`, `@DSH@` helyőrzőket ez a szkript tölti ki, és a
#  kész unitokat a `~/.config/systemd/user/` alá írja. Meglévő unitot NEM ír felül
#  mentés nélkül (`.bak-<időbélyeg>`).
#
#  HASZNÁLAT
#    bash linux/install-systemd.sh --repo /srv/dsh/repo
#    bash linux/install-systemd.sh --repo . --enable      # + bekapcsolás login utánra
#    bash linux/install-systemd.sh --dry-run
# ============================================================================
set -euo pipefail

REPO=""
ENABLE=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO=${2:-}; shift 2 ;;
    --enable) ENABLE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ismeretlen kapcsoló: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO=${REPO:-$(cd -- "$SCRIPT_DIR/.." && pwd)}
REPO=$(cd -- "$REPO" && pwd)
UNITDIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
STAMP=$(date +%Y%m%d-%H%M%S)
VERSION=$(cat "$REPO/VERSION" 2>/dev/null || echo latest)

NODE=$(command -v node || true)
if [ -z "$NODE" ]; then
  echo "HIBA: nincs node a PATH-on — a unitok nem tudnak elindulni." >&2
  exit 1
fi

DSH=$(command -v dsh || true)
if [ -n "$DSH" ]; then
  DSH_CMD=$DSH
else
  DSH_CMD="/usr/bin/env npx --yes @deepseek-ai/dsh@$VERSION"
  echo "FIGYELEM: nincs globális 'dsh' — a unit npx-szel indít: $DSH_CMD" >&2
  echo "         (gyorsabb: npm i -g @deepseek-ai/dsh)" >&2
fi

echo "Repó     : $REPO"
echo "Node     : $NODE"
echo "dsh      : $DSH_CMD"
echo "Unitok   : $UNITDIR"
echo "Mód      : $([ "$DRY_RUN" -eq 1 ] && echo 'dry-run' || echo 'telepítés')"

mkdir -p "$UNITDIR"
for src in "$REPO"/linux/systemd/*.in; do
  name=$(basename "$src" .in)
  dest="$UNITDIR/$name"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   [dry-run] %s → %s\n' "$src" "$dest"
    continue
  fi
  if [ -f "$dest" ] && ! cmp -s <(sed -e "s|@REPO@|$REPO|g" -e "s|@NODE@|$NODE|g" -e "s|@DSH@|$DSH_CMD|g" "$src") "$dest"; then
    cp "$dest" "$dest.bak-$STAMP"
    echo "   ~ $name: eltér a repótól, mentés: $name.bak-$STAMP"
  fi
  sed -e "s|@REPO@|$REPO|g" -e "s|@NODE@|$NODE|g" -e "s|@DSH@|$DSH_CMD|g" "$src" > "$dest"
  echo "   + $name"
done

if [ "$DRY_RUN" -eq 1 ]; then
  echo
  echo "[dry-run] systemctl --user daemon-reload"
  [ "$ENABLE" -eq 1 ] && echo "[dry-run] systemctl --user enable dsh-harness.service dsh-proxy.service dsh-robot.service dsh-retune.timer"
  exit 0
fi

if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "FIGYELEM: a systemd --user bus nem válaszol ebben a sessionben." >&2
  echo "         A unitok a helyükre kerültek; daemon-reload/start kézzel:" >&2
  echo "           systemctl --user daemon-reload && systemctl --user start dsh-harness.service" >&2
  echo "         (SSH/headless sessionben kellhet: loginctl enable-linger $USER)" >&2
  exit 0
fi

systemctl --user daemon-reload
echo "   daemon-reload kész"

# ── asztali belépő (a Windows-os tálcára tűzött ikon helyett) ──────────────
APPDIR=${XDG_DATA_HOME:-$HOME/.local/share}/applications
if [ -f "$REPO/linux/dsh.desktop.in" ]; then
  mkdir -p "$APPDIR"
  sed -e "s|@REPO@|$REPO|g" "$REPO/linux/dsh.desktop.in" > "$APPDIR/dsh.desktop"
  chmod +x "$REPO/linux/dsh-window.sh" 2>/dev/null || true
  echo "   + $APPDIR/dsh.desktop (a menüből indítható)"
fi

if [ "$ENABLE" -eq 1 ]; then
  systemctl --user enable dsh-harness.service dsh-proxy.service dsh-robot.service dsh-retune.timer
  echo "   bekapcsolva (login után indul)"
  echo "   megjegyzés: a felhasználói busz a login után él; ha a session nélkül is"
  echo "   futni kell, kell a 'loginctl enable-linger $USER'"
fi

cat <<EOF

Következő lépések:
  systemctl --user start dsh-harness.service
  systemctl --user status dsh-harness.service
  journalctl --user -u dsh-harness -n 30 --no-pager
  bash $REPO/linux/dsh-window.sh          # az ablak (chromium --app) a token URL-lel
EOF

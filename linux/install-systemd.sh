#!/usr/bin/env bash
# ============================================================================
#  install-systemd.sh — a tálca helyett: systemd --user unitok
#
#  A Windows-os tálca (src\DshTray.cs) Linuxon nem létezik; a feladatait ez a
#  négy unit veszi át:
#
#    dsh-harness.service   a háttér-GUI (dsh --profile dsh), Restart=on-failure
#                          — NEM kapcsoljuk be, mert a tálca (dsh-shell) indítja
#    dsh-proxy.service     a delegálási proxy (4123)
#    dsh-robot.service     a robot panel (4180) — a watchdog helyett
#    dsh-retune.service    + dsh-retune.timer: napi modell-újrahangoló
#
#  A `@REPO@`, `@NODE@`, `@DSH@`, `@PROFILE@`, `@STATE@` helyőrzőket ez a
#  szkript tölti ki, és a kész unitokat a `~/.config/systemd/user/` alá írja.
#  Meglévő unitot NEM ír felül mentés nélkül (`.bak-<időbélyeg>`).
#
#  HASZNÁLAT
#    bash linux/install-systemd.sh --repo /srv/dsh/repo --profile dsh
#    bash linux/install-systemd.sh --repo . --enable
#    bash linux/install-systemd.sh --dry-run
# ============================================================================
set -euo pipefail

REPO=""
PROFILE=${DSH_LINUX_PROFILE:-dsh}
STATE=${DSH_STATE_DIR:-$HOME/.local/state/dsh-linux}
DSHHOME=${DSH_HOME:-$HOME/.dsh}
ENABLE=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO=${2:-}; shift 2 ;;
    --profile) PROFILE=${2:-dsh}; shift 2 ;;
    --state) STATE=${2:-}; shift 2 ;;
    --dsh-home) DSHHOME=${2:-}; shift 2 ;;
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

NODE=$(command -v node || true)
if [ -z "$NODE" ]; then
  echo "HIBA: nincs node a PATH-on — a unitok nem tudnak elindulni." >&2
  exit 1
fi

DSH=$(command -v dsh || true)
if [ -z "$DSH" ]; then
  echo "HIBA: nincs globális 'dsh' a PATH-on." >&2
  echo "      Telepítsd: npm i -g @deepseek-ai/dsh@$(cat "$REPO/linux/engine-version.txt" 2>/dev/null || echo latest)" >&2
  exit 1
fi
DSH_CMD=$DSH

echo "Repó     : $REPO"
echo "Profil   : $PROFILE"
echo "State    : $STATE"
echo "DSH_HOME : $DSHHOME"
echo "Node     : $NODE"
echo "dsh      : $DSH_CMD"
echo "Unitok   : $UNITDIR"
echo "Mód      : $([ "$DRY_RUN" -eq 1 ] && echo 'dry-run' || echo 'telepítés')"

subst() {
  sed \
    -e "s|@REPO@|$REPO|g" \
    -e "s|@NODE@|$NODE|g" \
    -e "s|@DSH@|$DSH_CMD|g" \
    -e "s|@PROFILE@|$PROFILE|g" \
    -e "s|@STATE@|$STATE|g" \
    -e "s|@DSHHOME@|$DSHHOME|g" \
    "$1"
}

mkdir -p "$UNITDIR"
[ "$DRY_RUN" -eq 1 ] || mkdir -p "$STATE"

for src in "$REPO"/linux/systemd/*.in; do
  name=$(basename "$src" .in)
  dest="$UNITDIR/$name"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   [dry-run] %s → %s\n' "$src" "$dest"
    continue
  fi
  if [ -f "$dest" ] && ! cmp -s <(subst "$src") "$dest"; then
    cp "$dest" "$dest.bak-$STAMP"
    echo "   ~ $name: eltér a repótól, mentés: $name.bak-$STAMP"
  fi
  subst "$src" > "$dest"
  echo "   + $name"
done

if [ "$DRY_RUN" -eq 1 ]; then
  echo
  echo "[dry-run] systemctl --user daemon-reload"
  [ "$ENABLE" -eq 1 ] && echo "[dry-run] systemctl --user enable dsh-proxy.service dsh-robot.service dsh-retune.timer"
  exit 0
fi

if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "FIGYELEM: a systemd --user bus nem válaszol ebben a sessionben." >&2
  echo "         A unitok a helyükre kerültek; daemon-reload/start kézzel:" >&2
  echo "           systemctl --user daemon-reload" >&2
  echo "           systemctl --user enable --now dsh-proxy.service dsh-robot.service dsh-retune.timer" >&2
  echo "         (SSH/headless sessionben kellhet: loginctl enable-linger $USER)" >&2
  exit 0
fi

systemctl --user daemon-reload
echo "   daemon-reload kész"

if [ "$ENABLE" -eq 1 ]; then
  # A harness-t NEM kapcsoljuk be: azt a tálca indítja. Így nincs két példány.
  systemctl --user enable dsh-proxy.service dsh-robot.service dsh-retune.timer
  echo "   bekapcsolva: proxy, robot panel, retune timer (a harness a tálcáé)"
  echo "   megjegyzés: a felhasználói busz a login után él; ha a session nélkül is"
  echo "   futni kell, kell a 'loginctl enable-linger $USER'"
fi

cat <<EOF

Következő lépések:
  systemctl --user start dsh-proxy.service dsh-robot.service
  systemctl --user start dsh-retune.timer
  ~/.local/bin/dsh-shell                    # a tálca + 2×3 paneles ablak
  dsh web                                   # plain fallback (a web profil érintetlen)

  A dsh-harness.service csak akkor kell, ha a tálca nélkül akarod futtatni:
    systemctl --user start dsh-harness.service
  (a tálcával EGYÜTT ne indítsd — két harness lenne)
EOF

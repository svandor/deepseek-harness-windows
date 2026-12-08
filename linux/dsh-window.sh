#!/usr/bin/env bash
# ============================================================================
#  dsh-window.sh — a DSH ablaka Linuxon (a WebView2-es DshWindow.exe helyett)
#
#  A Windows-os natív ablakot (WPF + WebView2, panelekkel) Linuxon nem lehet
#  portolni. Helyette a legegyszerűbb valódi megfelelő: a Chromium/Chrome
#  "app módja" (`--app=`) — saját ablak, saját ikon-csoport, nincs böngésző-UI.
#
#  A TOKEN: a motor a `~/.dsh/dsh-web/harness.log` fájlba írja az URL-t:
#      dsh web: http://127.0.0.1:3080/?token=…
#  Ezt olvassa ez a szkript (nem kell kézzel kikeresni a naplóból), és ha még
#  nincs, elindítja a systemd unitot, majd vár rá.
#
#  HASZNÁLAT
#    bash linux/dsh-window.sh                 # megnyitja (szükség esetén indít)
#    bash linux/dsh-window.sh --url <URL>     # kézzel megadott URL
#    bash linux/dsh-window.sh --wait 60       # legfeljebb 60 s várakozás
#    bash linux/dsh-window.sh --print         # csak kiírja a URL-t
# ============================================================================
set -euo pipefail

DSH_HOME=${DSH_HOME:-$HOME/.dsh}
LOG="$DSH_HOME/dsh-web/harness.log"
STATE_DIR=${DSH_STATE_DIR:-$HOME/.local/state/dsh-linux}
DATA_DIR=${XDG_DATA_HOME:-$HOME/.local/share}/dsh-window
WAIT=30
URL=""
PRINT_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL=${2:-}; shift 2 ;;
    --wait) WAIT=${2:-30}; shift 2 ;;
    --print) PRINT_ONLY=1; shift ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ismeretlen kapcsoló: $1" >&2; exit 2 ;;
  esac
done

read_url() {
  # 0.2.2-n a motor a token-URL-t a stdoutra írja; a tálca/shell a
  # $DSH_STATE_DIR/harness.url-ba menti. A régi ~/.dsh/dsh-web/harness.log
  # csak tartalék (0.1.x).
  if [ -f "$STATE_DIR/harness.url" ]; then
    tr -d '\r\n' < "$STATE_DIR/harness.url" 2>/dev/null || true
    return 0
  fi
  [ -f "$LOG" ] || return 0
  grep -o 'http://[^ ]*' "$LOG" 2>/dev/null | tail -1 || true
}

if [ -z "$URL" ]; then
  URL=$(read_url)
fi

if [ -z "$URL" ]; then
  echo "Nincs token URL a $LOG / $STATE_DIR/harness.url fájlban — a harness még nem indult el."
  if command -v systemctl >/dev/null 2>&1; then
    echo "dsh-harness.service indítása…"
    systemctl --user start dsh-harness.service || echo "  (a unit indítása nem sikerült — kézi indítás: dsh web)"
  fi
  waited=0
  while [ -z "$URL" ] && [ "$waited" -lt "$WAIT" ]; do
    sleep 1
    waited=$((waited + 1))
    URL=$(read_url)
  done
fi

if [ -z "$URL" ]; then
  cat >&2 <<EOF
HIBA: ${WAIT} s alatt nem jelent meg token URL.
  indítsd kézzel:   dsh web --no-open
  majd nézd meg:    cat $LOG
EOF
  exit 1
fi

case "$URL" in
  *token=*) : ;;
  *) echo "FIGYELEM: az URL-ben nincs token — a felület hitelesítést fog kérni." >&2 ;;
esac

if [ "$PRINT_ONLY" -eq 1 ]; then
  printf '%s\n' "$URL"
  exit 0
fi

for browser in helium chromium chromium-browser google-chrome google-chrome-stable brave-browser; do
  if command -v "$browser" >/dev/null 2>&1; then
    mkdir -p "$DATA_DIR"
    exec "$browser" \
      --app="$URL" \
      --class=DeepSeekHarness \
      --user-data-dir="$DATA_DIR" \
      --no-first-run \
      --no-default-browser-check
  fi
done

if command -v xdg-open >/dev/null 2>&1; then
  echo "FIGYELEM: nincs Chromium/Chrome — a böngészőben nyílik (nincs app-ablak)." >&2
  exec xdg-open "$URL"
fi

echo "HIBA: sem Chromium/Chrome, sem xdg-open nincs a PATH-on." >&2
echo "Telepítés: apt install chromium   (vagy google-chrome)" >&2
exit 1

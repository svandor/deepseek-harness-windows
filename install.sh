#!/usr/bin/env bash
# ============================================================================
#  install.sh — DeepSeek Harness telepítés Linuxon (git-ből)
#
#  MIRE VALÓ: a Windows-os install.ps1 Linux-megfelelője. Ugyanazt a három
#  dolgot végzi el, junction helyett symlinkkel:
#
#    1) a 15 projekt-plugin bekötése a ~/.dsh/profiles/node_modules alá (symlink),
#    2) a profil-patch és a preset-bejegyzések betétele (a pluginok mountolásához),
#    3) a systemd --user unitok telepítése (a tálca helyett: autostart, felügyelet,
#       ütemezett feladatok).
#
#  HASZNÁLAT
#    bash install.sh                 # telepítés (kérdés nélkül, de nem ír felül semmit)
#    bash install.sh --dry-run       # csak kiírja, mit tenne
#    bash install.sh --no-systemd    # unitok nélkül (csak pluginok + profil)
#    bash install.sh --systemd       # unitok is (~/.config/systemd/user)
#    DSH_HOME=/srv/dsh-home bash install.sh      # más DSH-home (pl. teszt)
#    REPO_ROOT más, mint a szkript helye: REPO_ROOT=/srv/dsh/repo bash install.sh
#
#  BIZTONSÁG: semmit nem töröl. Ha egy név már foglalt, a meglévőt
#  `<név>.bak-<időbélyeg>` névre nevezi át (a projekt lomtár-szabálya szerint:
#  visszaállítható), és utána köti be a symlinket.
#
#  Amit NEM tesz meg: a `~/.dsh/settings.yaml` átemelését (az providereket,
#  API-kulcsokat és a modell-listát tartalmaz — az a felhasználó döntése), és a
#  motor telepítését (`npm i -g @deepseek-ai/dsh` vagy `npx`).
# ============================================================================
set -euo pipefail

DRY_RUN=0
WITH_SYSTEMD=0
DO_CHECK=1

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --systemd) WITH_SYSTEMD=1 ;;
    --no-systemd) WITH_SYSTEMD=0 ;;
    --no-check) DO_CHECK=0 ;;
    -h|--help) sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ismeretlen kapcsoló: $arg (--help)" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=${REPO_ROOT:-$SCRIPT_DIR}
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
STAMP=$(date +%Y%m%d-%H%M%S)

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   [dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

[ -d "$REPO_ROOT/plugins" ] || { echo "HIBA: $REPO_ROOT nem a DSH repó (nincs plugins/)" >&2; exit 1; }
[ -f "$REPO_ROOT/VERSION" ] || echo "FIGYELEM: nincs VERSION fájl — nem ez a repó gyökere?" >&2

say "Repó     : $REPO_ROOT"
say "DSH_HOME : $DSH_HOME"
say "Mód      : $([ "$DRY_RUN" -eq 1 ] && echo 'dry-run (nem módosít)' || echo 'telepítés')"

# ─────────────────────────────────────────────────────────────────────────────
# 0) Alapállapot
# ─────────────────────────────────────────────────────────────────────────────
step '0) Könyvtárak'
if [ ! -d "$DSH_HOME" ]; then
  say "   a DSH_HOME még nincs meg; a motor első indulása hozza létre:"
  say "     dsh web --no-open      # vagy: npx @deepseek-ai/dsh@$(cat "$REPO_ROOT/VERSION" 2>/dev/null || echo latest) web --no-open"
  say "   (a szkript a hiányzó mappákat létrehozza, a motort nem telepíti)"
fi
run mkdir -p "$DSH_HOME/profiles/node_modules"
run mkdir -p "$DSH_HOME/.agent-presets/standard-free"

# ─────────────────────────────────────────────────────────────────────────────
# 1) Pluginok: junction (Windows) → symlink (Linux)
# ─────────────────────────────────────────────────────────────────────────────
step '1) Pluginok bekötése (symlink)'
linked=0
skipped=0
for dir in "$REPO_ROOT"/plugins/*/; do
  name=$(basename "$dir")
  target="$DSH_HOME/profiles/node_modules/$name"
  if [ -L "$target" ]; then
    current=$(readlink "$target")
    if [ "$current" = "$dir" ] || [ "$current" = "${dir%/}" ]; then
      say "   = $name (már a repóra mutat)"
      skipped=$((skipped + 1))
      continue
    fi
    say "   ~ $name: más célra mutat ($current) → áthelyezés .bak-$STAMP"
    run mv "$target" "$target.bak-$STAMP"
  elif [ -e "$target" ]; then
    say "   ~ $name: már létezik (nem symlink) → áthelyezés .bak-$STAMP"
    run mv "$target" "$target.bak-$STAMP"
  fi
  run ln -s "${dir%/}" "$target"
  say "   + $name"
  linked=$((linked + 1))
done
say "   összegzés: $linked bekötve, $skipped már rendben"

# ─────────────────────────────────────────────────────────────────────────────
# 2) Profil-patch (10 insert) és preset-bejegyzések (4 insert)
# ─────────────────────────────────────────────────────────────────────────────
step '2) Profil-patch és preset'
PATCH="$DSH_HOME/profiles/web/cordis.patch.yml"
PATCH_TEMPLATE="$REPO_ROOT/linux/profile/cordis.patch.example.yml"
if [ ! -f "$PATCH" ]; then
  if [ -f "$PATCH_TEMPLATE" ]; then
    say "   + új profil-patch a sablonból: $PATCH"
    run mkdir -p "$DSH_HOME/profiles/web"
    run cp "$PATCH_TEMPLATE" "$PATCH"
  else
    say "   ! nincs sablon ($PATCH_TEMPLATE) — a patch kézzel kell"
  fi
elif grep -q 'dsh-ui-extras' "$PATCH"; then
  say "   = a profil-patch már tartalmazza a projekt-pluginokat ($PATCH)"
else
  say "   ~ a profil-patch létezik, de a projekt-pluginok nincsenek benne"
  say "     a sablon blokkját kézzel kell átemelni: $PATCH_TEMPLATE"
  say "     (mentés készül: $PATCH.bak-$STAMP)"
  run cp "$PATCH" "$PATCH.bak-$STAMP"
fi

PRESET="$DSH_HOME/.agent-presets/standard-free/agent.cordis.yml"
PRESET_INSERTS="$REPO_ROOT/linux/preset-inserts.yml"
if [ -f "$PRESET" ]; then
  if grep -q 'dsh-terminal-tool' "$PRESET"; then
    say "   = a preset már tartalmazza az agent-oldali pluginokat"
  elif [ -f "$PRESET_INSERTS" ]; then
    if [ "$DRY_RUN" -eq 0 ]; then
      cp "$PRESET" "$PRESET.bak-$STAMP"
      printf '\n' >> "$PRESET"
      cat "$PRESET_INSERTS" >> "$PRESET"
    else
      printf '   [dry-run] %s hozzáfűzése: %s\n' "$PRESET_INSERTS" "$PRESET"
    fi
    say "   + preset-bejegyzések hozzáfűzve (mentés: $PRESET.bak-$STAMP)"
  fi
else
  say "   ! nincs preset ($PRESET) — a motor első indulása hozza létre; utána futtasd újra ezt a szkriptet"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 3) systemd --user unitok (a tálca helyett)
# ─────────────────────────────────────────────────────────────────────────────
if [ "$WITH_SYSTEMD" -eq 1 ]; then
  step '3) systemd --user unitok'
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   [dry-run] bash %s --repo %s\n' "$REPO_ROOT/linux/install-systemd.sh" "$REPO_ROOT"
  else
    bash "$REPO_ROOT/linux/install-systemd.sh" --repo "$REPO_ROOT"
  fi
else
  step '3) systemd --user unitok'
  say '   kihagyva (a --systemd kapcsolóval telepíthető: autostart, proxy, robot panel, timerek)'
fi

# ─────────────────────────────────────────────────────────────────────────────
# 4) Ellenőrzés
# ─────────────────────────────────────────────────────────────────────────────
if [ "$DO_CHECK" -eq 1 ]; then
  step '4) Linux-preflight'
  if command -v node >/dev/null 2>&1; then
    if [ "$DRY_RUN" -eq 1 ]; then
      say '   [dry-run] node tools/linux-preflight.mjs'
    else
      node "$REPO_ROOT/tools/linux-preflight.mjs" || say '   (a preflight hiányt jelzett — lásd fent)'
    fi
  else
    say '   ! nincs node a PATH-on — a motor sem indul el'
  fi
fi

step 'Kész — a következő lépések'
cat <<EOF
   1) motor:      dsh web --no-open          # vagy npx @deepseek-ai/dsh@latest web --no-open
   2) token URL:  grep -o 'http://[^ ]*' ~/.dsh/dsh-web/harness.log | tail -1
   3) ablak:      bash $REPO_ROOT/linux/dsh-window.sh      # chromium --app a token URL-lel
   4) daemon:     bash $REPO_ROOT/linux/install-systemd.sh --repo $REPO_ROOT
                  systemctl --user start dsh-harness.service
   5) ellenőrzés: node $REPO_ROOT/tools/linux-preflight.mjs

   A részletes útmutató: docs/LINUX-ATTELEPITES.md (13. pont: telepítés git-ből)
EOF

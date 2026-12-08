#!/usr/bin/env bash
# ============================================================================
#  install.sh — DeepSeek Harness telepítés Linuxra (git-ből)
#
#  MIRE VALÓ: a Windows-os install.ps1 Linux-megfelelője. A LÉNYEG, ami a
#  Windows-ossal szemben megváltozott:
#
#    * a saját DSH külön profilt kap (`dsh`), a `web` profil ÉRINTETLEN marad —
#      így a plain `dsh web` mindig fallback;
#    * a 15 projekt-plugin symlinkje a `~/.dsh/profiles/node_modules` alá kerül;
#    * a `standard-free` agent-preset 0.2.2-es bundle-deklarációként él
#      (`~/.dsh/cordis.patch.yml`), nem a régi `.agent-presets/` könyvtárban;
#    * a Windows `settings.yaml` és a credentials `refs` blokkja átemelhető
#      (`--from-windows`, alapból be, ha megtalálja a Windows home-ot);
#    * a 2×3 paneles tálcát a `linux/shell/dsh_shell.py` adja, KDE autostarttal;
#    * a systemd unitok idézőjelezve vannak (a repó útjában szóköz van).
#
#  HASZNÁLAT
#    bash install.sh                     # telepítés (a meglévőt backupolja)
#    bash install.sh --dry-run           # csak kiírja, mit tenne
#    bash install.sh --no-systemd        # unitok nélkül
#    bash install.sh --systemd           # unitok is
#    bash install.sh --no-windows        # ne nyúljon a Windows settings-hez
#    DSH_HOME=/srv/dsh-home bash install.sh
#    DSH_LINUX_PROFILE=dsh bash install.sh
#
#  BIZTONSÁG: semmit nem töröl. Minden felülírt fájl `.bak-<időbélyeg>` névre
#  kerül. A `web` profilt és a Windows-os fájlokat NEM módosítja.
# ============================================================================
set -euo pipefail

DRY_RUN=0
WITH_SYSTEMD=0
DO_CHECK=1
FROM_WINDOWS=1

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --systemd) WITH_SYSTEMD=1 ;;
    --no-systemd) WITH_SYSTEMD=0 ;;
    --no-check) DO_CHECK=0 ;;
    --no-windows) FROM_WINDOWS=0 ;;
    --from-windows) FROM_WINDOWS=1 ;;
    -h|--help) sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ismeretlen kapcsoló: $arg (--help)" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=${REPO_ROOT:-$SCRIPT_DIR}
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
PROFILE=${DSH_LINUX_PROFILE:-dsh}
STATE_DIR=${DSH_STATE_DIR:-$HOME/.local/state/dsh-linux}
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
write_file() {
  local path=$1
  shift
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   [dry-run] write %s\n' "$path"
  else
    printf '%s\n' "$*" > "$path"
  fi
}

[ -d "$REPO_ROOT/plugins" ] || { echo "HIBA: $REPO_ROOT nem a DSH repó (nincs plugins/)" >&2; exit 1; }
[ -f "$REPO_ROOT/VERSION" ] || echo "FIGYELEM: nincs VERSION fájl — nem ez a repó gyökere?" >&2

say "Repó     : $REPO_ROOT"
say "DSH_HOME : $DSH_HOME"
say "Profil   : $PROFILE  (a plain fallback: web — érintetlen)"
say "State    : $STATE_DIR"
say "Mód      : $([ "$DRY_RUN" -eq 1 ] && echo 'dry-run (nem módosít)' || echo 'telepítés')"

if [ "$DRY_RUN" -eq 0 ]; then
  if ! mkdir -p "$DSH_HOME/profiles" 2>/dev/null || ! touch "$DSH_HOME/.write-test-$$" 2>/dev/null; then
    echo "HIBA: a $DSH_HOME nem írható ebből a sessionből." >&2
    echo "      Futtasd Konsole-ból, vagy add meg a szükséges írási jogot." >&2
    exit 1
  fi
  rm -f -- "$DSH_HOME/.write-test-$$"
  mkdir -p "$STATE_DIR"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 0) Biztonsági mentés a ~/.dsh-ból (a repóról külön mentés készült)
# ─────────────────────────────────────────────────────────────────────────────
step '0) Biztonsági mentés'
BACKUP="$DSH_HOME/backups/pre-linux-$STAMP"
if [ "$DRY_RUN" -eq 1 ]; then
  say "   [dry-run] mentés ide: $BACKUP"
else
  mkdir -p "$BACKUP"
  for rel in settings.yaml .credentials.yaml cordis.patch.yml; do
    [ -f "$DSH_HOME/$rel" ] && cp -a "$DSH_HOME/$rel" "$BACKUP/$(basename "$rel")"
  done
  [ -f "$DSH_HOME/profiles/web/cordis.patch.yml" ] && cp -a "$DSH_HOME/profiles/web/cordis.patch.yml" "$BACKUP/web-cordis.patch.yml"
  [ -d "$DSH_HOME/profiles/$PROFILE" ] && cp -a "$DSH_HOME/profiles/$PROFILE" "$BACKUP/profile-$PROFILE"
  say "   mentés: $BACKUP"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 1) Pluginok: symlink a ~/.dsh/profiles/node_modules alá
# ─────────────────────────────────────────────────────────────────────────────
step '1) Pluginok bekötése (symlink)'
run mkdir -p "$DSH_HOME/profiles/node_modules"
linked=0
skipped=0
for dir in "$REPO_ROOT"/plugins/*/; do
  name=$(basename "$dir")
  target="$DSH_HOME/profiles/node_modules/$name"
  if [ -L "$target" ] && [ "$(readlink "$target")" = "${dir%/}" ]; then
    say "   = $name (már a repóra mutat)"
    skipped=$((skipped + 1))
    continue
  fi
  if [ -e "$target" ] || [ -L "$target" ]; then
    say "   ~ $name: más célra mutat → mentés .bak-$STAMP"
    run mv "$target" "$target.bak-$STAMP"
  fi
  run ln -s "${dir%/}" "$target"
  say "   + $name"
  linked=$((linked + 1))
done
say "   összegzés: $linked bekötve, $skipped már rendben"

# ─────────────────────────────────────────────────────────────────────────────
# 2) Saját profil (dsh) — a web profilt NEM érintjük
# ─────────────────────────────────────────────────────────────────────────────
step "2) Saját profil: $PROFILE"
PDIR="$DSH_HOME/profiles/$PROFILE"
run mkdir -p "$PDIR"
if [ ! -f "$PDIR/package.json" ]; then
  if [ -f "$DSH_HOME/profiles/web/package.json" ]; then
    run cp "$DSH_HOME/profiles/web/package.json" "$PDIR/package.json"
  else
    run cp "$REPO_ROOT/linux/profile/package.json" "$PDIR/package.json"
  fi
  say "   + package.json (bundle-lista)"
fi
if [ ! -f "$PDIR/pnpm-workspace.yaml" ]; then
  run cp "$REPO_ROOT/linux/profile/pnpm-workspace.yaml" "$PDIR/pnpm-workspace.yaml"
  say "   + pnpm-workspace.yaml"
fi
if [ ! -f "$PDIR/cordis.yml" ]; then
  write_file "$PDIR/cordis.yml" '[]'
  say "   + cordis.yml (a motor generálja)"
fi
if [ -f "$PDIR/cordis.patch.yml" ] && ! cmp -s "$REPO_ROOT/linux/profile/dsh.patch.yml" "$PDIR/cordis.patch.yml"; then
  run cp "$PDIR/cordis.patch.yml" "$PDIR/cordis.patch.yml.bak-$STAMP"
  say "   ~ a meglévő profil-patch mentve: cordis.patch.yml.bak-$STAMP"
fi
run cp "$REPO_ROOT/linux/profile/dsh.patch.yml" "$PDIR/cordis.patch.yml"
say "   + cordis.patch.yml (host-pluginok + standard-free default)"

# ─────────────────────────────────────────────────────────────────────────────
# 3) Home patch: a standard-free preset deklarációja (minden profil látja)
# ─────────────────────────────────────────────────────────────────────────────
step '3) Home patch (agent-preset deklaráció)'
HOMEPATCH="$DSH_HOME/cordis.patch.yml"
if [ -f "$HOMEPATCH" ]; then
  if grep -q 'preset-standard-free' "$HOMEPATCH"; then
    say "   = a home patch már tartalmazza a standard-free deklarációt"
  else
    run cp "$HOMEPATCH" "$HOMEPATCH.bak-$STAMP"
    if [ "$DRY_RUN" -eq 0 ]; then
      printf '\n' >> "$HOMEPATCH"
      cat "$REPO_ROOT/linux/profile/home.patch.yml" >> "$HOMEPATCH"
    fi
    say "   + standard-free deklaráció hozzáfűzve (mentés: cordis.patch.yml.bak-$STAMP)"
  fi
else
  run cp "$REPO_ROOT/linux/profile/home.patch.yml" "$HOMEPATCH"
  say "   + home patch létrehozva"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 4) Windows settings + credentials refs átemelése (opcionális)
# ─────────────────────────────────────────────────────────────────────────────
step '4) Windows beállítások / credentials'
WIN_HOME=${DSH_WINDOWS_HOME:-}
if [ -z "$WIN_HOME" ] && [ "$FROM_WINDOWS" -eq 1 ]; then
  for candidate in "/run/media/$(id -un)/Windows/Users"/*/.dsh "/mnt/c/Users"/*/.dsh; do
    if [ -f "$candidate/settings.yaml" ]; then
      WIN_HOME="$candidate"
      break
    fi
  done
fi
if [ "$FROM_WINDOWS" -eq 0 ]; then
  say "   kihagyva (--no-windows); a meglévő Linux settings/credentials marad"
elif [ -z "$WIN_HOME" ] || [ ! -f "$WIN_HOME/settings.yaml" ]; then
  say "   ! nem található Windows DSH home — a meglévő Linux settings/credentials marad"
  say "     (kézzel: DSH_WINDOWS_HOME=/run/media/.../Users/<user>/.dsh bash install.sh)"
else
  say "   Windows home: $WIN_HOME"
  if [ -f "$DSH_HOME/settings.yaml.imported" ] && [ ! -f "$DSH_HOME/settings.yaml" ]; then
    say "   a settings.yaml már importálva (settings.yaml.imported) — kihagyva"
  else
    [ -f "$DSH_HOME/settings.yaml" ] && run cp "$DSH_HOME/settings.yaml" "$DSH_HOME/settings.yaml.bak-$STAMP"
  if [ "$DRY_RUN" -eq 0 ]; then
    python3 - "$WIN_HOME/settings.yaml" "$DSH_HOME/settings.yaml" <<'PY'
import sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text(encoding='utf-8')
out = []
skip = False
for line in text.splitlines(keepends=True):
    if line.startswith('agent-presets:'):
        skip = True
        continue
    if skip:
        # a szekció a következő top-level kulcsig tart; a default-ot a profil
        # patch adja (a plain web profilnak `standard` kell maradjon)
        if line.startswith(('agent-loop:', 'jobs-local:')) or (line.strip() and not line.startswith((' ', '\t', '#'))):
            skip = False
        else:
            continue
    out.append(line)
dst.write_text(''.join(out), encoding='utf-8')
print(f"   settings.yaml átemelve ({len(''.join(out).splitlines())} sor, agent-presets nélkül)")
PY
  fi
  fi
  [ -f "$DSH_HOME/.credentials.yaml" ] && run cp "$DSH_HOME/.credentials.yaml" "$DSH_HOME/.credentials.yaml.bak-$STAMP"
  if [ "$DRY_RUN" -eq 0 ]; then
    python3 - "$WIN_HOME/.credentials.yaml" "$DSH_HOME/.credentials.yaml" <<'PY'
import re
import sys
from pathlib import Path
win, linux = Path(sys.argv[1]), Path(sys.argv[2])
if not linux.exists():
    linux.write_text(win.read_text(encoding='utf-8'), encoding='utf-8')
    print("   credentials.yaml átmásolva")
else:
    ltext = linux.read_text(encoding='utf-8')
    if re.search(r'(?m)^refs:\s*$', ltext):
        print("   credentials: a Linux fájlban már van refs — nem írom felül")
    else:
        wtext = win.read_text(encoding='utf-8')
        match = re.search(r'(?m)^refs:\s*$', wtext)
        if match is None:
            print("   credentials: a Windows fájlban nincs refs — kihagyva")
        else:
            block = wtext[match.start():].rstrip() + "\n"
            linux.write_text(ltext.rstrip() + "\n\n" + block, encoding='utf-8')
            print("   credentials: refs blokk hozzáfűzve (a Linux account rekordok megmaradtak)")
PY
    chmod 600 "$DSH_HOME/.credentials.yaml" 2>/dev/null || true
  fi
fi

# ─────────────────────────────────────────────────────────────────────────────
# 5) Linux shell + .desktop + KDE autostart
# ─────────────────────────────────────────────────────────────────────────────
step '5) Linux shell (2×3 panel + tálca)'
BINDIR="$HOME/.local/bin"
APPDIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
AUTOSTART="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
run mkdir -p "$BINDIR" "$APPDIR" "$AUTOSTART"
WRAPPER="$BINDIR/dsh-shell"
PYTHON=$(command -v python3 || echo /usr/bin/python3)
if [ "$DRY_RUN" -eq 1 ]; then
  say "   [dry-run] wrapper: $WRAPPER"
else
  printf '#!/usr/bin/env bash\nexec %q %q "$@"\n' "$PYTHON" "$REPO_ROOT/linux/shell/dsh_shell.py" > "$WRAPPER"
  chmod +x "$WRAPPER"
  chmod +x "$REPO_ROOT/linux/shell/dsh_shell.py" 2>/dev/null || true
  say "   + $WRAPPER"
fi
if [ "$DRY_RUN" -eq 0 ]; then
  cat > "$APPDIR/dsh-shell.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Harness (Linux)
Comment=2×3 paneles, tálcaikonos saját DSH (profil: $PROFILE)
Exec=$WRAPPER
Icon=$REPO_ROOT/assets/dsh.ico
Terminal=false
Categories=Development;Utility;
StartupWMClass=dsh-shell
EOF
  cat > "$AUTOSTART/dsh-shell.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Harness
Comment=A saját DSH tálcája (2×3 panel)
Exec=$WRAPPER --autostart
Icon=$REPO_ROOT/assets/dsh.ico
Terminal=false
X-KDE-autostart-after=panel
OnlyShowIn=KDE;
NoDisplay=true
EOF
  cat > "$APPDIR/dsh-web-fallback.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Harness — plain fallback (dsh web)
Comment=A gyári web profil; akkor használd, ha a saját profil nem indul
Exec=dsh web --port 0
Icon=$REPO_ROOT/assets/dsh.ico
Terminal=true
Categories=Development;Utility;
EOF
  say "   + $APPDIR/dsh-shell.desktop"
  say "   + $APPDIR/dsh-web-fallback.desktop"
  say "   + $AUTOSTART/dsh-shell.desktop"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 6) systemd --user unitok (a tálca helyett a háttérszolgáltatásoknak)
# ─────────────────────────────────────────────────────────────────────────────
step '6) systemd --user'
if [ "$WITH_SYSTEMD" -eq 1 ]; then
  run bash "$REPO_ROOT/linux/install-systemd.sh" --repo "$REPO_ROOT" --profile "$PROFILE" --state "$STATE_DIR" --dsh-home "$DSH_HOME" --enable
else
  say "   kihagyva (a --systemd kapcsolóval telepíthető)"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 7) Ellenőrzés
# ─────────────────────────────────────────────────────────────────────────────
if [ "$DO_CHECK" -eq 1 ]; then
  step '7) Linux-preflight'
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

step 'Kész'
cat <<EOF
   Saját (2×3 + tálca):  $WRAPPER          # vagy a menüből: DeepSeek Harness (Linux)
   Plain fallback:       dsh web           # a web profil érintetlen
   Profil közvetlenül:   dsh --profile $PROFILE
   Autostart:            $AUTOSTART/dsh-shell.desktop

   A futó DSH-t NEM indítottam újra. A tálca a következő indításnál / a menüből
   veszi át; a most futó példány (ha a 3080-at használja) miatt a shell a
   következő szabad portra indul, amíg azt le nem állítod.

   Ha a systemd --user bus ebben a sessionben nem elérhető, futtasd Konsole-ból:
     systemctl --user daemon-reload
     systemctl --user enable --now dsh-proxy.service dsh-robot.service dsh-retune.timer
EOF

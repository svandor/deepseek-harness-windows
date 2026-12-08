#!/usr/bin/env python3
"""Közös Windows/Linux DSH workspace- és session-tár.

A DSH 0.2.2 mindkét operációs rendszeren ugyanazt a v4-es session-formátumot
használja (a Windows 0.1.5 v3-asa a 0.2.2-vel olvasható). Ez az eszköz a két
~/.dsh session-, storages- és attachments-könyvtárából egy közös, a repóban
lévő .dsh-shared/ store-t készít, a workspace-regisztert összefésüli, a Windows
meghajtóbetűs útjaihoz Linux path-alias symlinkeket készít, majd --activate
esetén a Linux ~/.dsh könyvtárait erre a store-ra cseréli (mentéssel).

Használat:
  python3 linux/share-history.py prepare [--skip-attachments]
  python3 linux/share-history.py status
  python3 linux/share-history.py activate [--force]
  python3 linux/share-history.py activate --rollback <backup-dir>

A prepare/activate nem indít és nem állít le semmit. Az activate csak akkor
cseréli a ~/.dsh/sessions|storages|attachments könyvtárakat, ha nincs más,
ugyanazt a DSH_HOME-ot használó harness-folyamat (--force felülírja).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
import uuid
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SHARED = REPO / ".dsh-shared"
LINUX_HOME = Path(os.path.expanduser("~/.dsh"))
WINDOWS_HOME = Path("/run/media/svandor/Windows/Users/info/.dsh")
ALIAS_DIR = Path(os.path.expanduser("~/.local/state/dsh-linux/aliases"))
LINUX_STATE = Path(os.path.expanduser("~/.local/state/dsh-linux"))
BACKUP_ROOT = LINUX_STATE / "shared-history-backups"

# A két OS workspace-regisztere. A Windows-e a kanonikus (a D: a Fagylalt
# kötet, amit a Linux /mnt/fagylalt alá mountol); a Linux repo-workspace
# sessionjeit ebbe olvasztjuk.
WINDOWS_REPO_WORKSPACE = "dd91ab0e-9696-428c-b0d2-6bbe7c86f036"  # D:\Szerver\Deepseek Harness
LINUX_REPO_WORKSPACE = "c01275a2-888f-4b50-b4ed-a31886876f12"    # /mnt/fagylalt/Szerver/Deepseek Harness
LINUX_DEFAULT_WORKSPACE = "077d9988-ba0e-4214-9f96-0ada263a517c"  # /home/.../default-workspace

WINDOWS_REPO_SLUG = "--D-Szerver-Deepseek~0020Harness--"
LINUX_REPO_SLUG = "--mnt-fagylalt-Szerver-Deepseek~0020Harness--"

LINUX_MOUNTS = {
    "D:\\": "/mnt/fagylalt/",
    "C:\\": "/run/media/svandor/Windows/",
}


def log(message: str) -> None:
    print(f"[share-history] {message}", flush=True)


def die(message: str) -> None:
    print(f"[share-history] HIBA: {message}", file=sys.stderr, flush=True)
    raise SystemExit(2)


def read_ws(path: Path) -> dict:
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    tmp.replace(path)


def copy_tree(src: Path, dst: Path) -> None:
    """shutil.copytree, ami már létező fájlokat is frissít (resumable)."""
    if not src.is_dir():
        log(f"kihagyva (nincs): {src}")
        return
    dst.mkdir(parents=True, exist_ok=True)
    for root, dirs, files in os.walk(src):
        rel = Path(root).relative_to(src)
        target = dst / rel
        target.mkdir(parents=True, exist_ok=True)
        for name in files:
            s = Path(root) / name
            t = target / name
            try:
                if t.exists() and t.stat().st_size == s.stat().st_size and t.stat().st_mtime >= s.stat().st_mtime:
                    continue
                shutil.copy2(s, t)
            except OSError as error:
                log(f"másolási hiba {s}: {error}")


def copy_sessions(src_root: Path, dst_root: Path, slug: str | None = None) -> int:
    if not src_root.is_dir():
        return 0
    count = 0
    if slug is None:
        copy_tree(src_root, dst_root)
        return sum(1 for _ in src_root.iterdir())
    src = src_root / slug
    if not src.is_dir():
        return 0
    for session in src.iterdir():
        if session.is_dir():
            copy_tree(session, dst_root / slug / session.name)
            count += 1
    return count


def linux_target(path: str) -> str | None:
    """Windows abszolút út -> Linux mount-út."""
    for prefix, target in LINUX_MOUNTS.items():
        if path.lower().startswith(prefix.lower()):
            return target + path[len(prefix):].replace("\\", "/")
    return None


def make_aliases(workspaces: dict) -> int:
    ALIAS_DIR.mkdir(parents=True, exist_ok=True)
    count = 0
    for workspace in workspaces.values():
        path = str(workspace.get("path") or "")
        if not path:
            continue
        target = linux_target(path)
        if target is None:
            continue
        link = ALIAS_DIR / path  # pl. "D:\Szerver\Deepseek Harness" egyetlen komponens
        if link.is_symlink() or link.exists():
            try:
                if link.resolve() == Path(target).resolve():
                    count += 1
                    continue
                link.unlink()
            except OSError:
                pass
        try:
            link.symlink_to(target, target_is_directory=True)
            count += 1
        except OSError as error:
            log(f"alias hiba {path!r}: {error}")
    # A Linux-oldali abszolút utak (a mostani sessionök cwd-je) Windows-on a
    # C:\mnt\fagylalt junctionnel oldhatók fel; itt nem kell symlink.
    return count


def merge_workspaces(linux_ws: dict, windows_ws: dict) -> tuple[dict, dict]:
    merged = json.loads(json.dumps(windows_ws))
    tables = merged.setdefault("tables", {}).setdefault("workspaces", {})
    global_ = merged.setdefault("global", {})
    if WINDOWS_REPO_WORKSPACE not in tables:
        die(f"a Windows workspace-regiszterben nincs a repo-workspace: {WINDOWS_REPO_WORKSPACE}")

    linux_repo = (linux_ws.get("tables", {}).get("workspaces", {}) or {}).get(LINUX_REPO_WORKSPACE)
    if linux_repo:
        ids = tables[WINDOWS_REPO_WORKSPACE].setdefault("sessionIds", [])
        before = len(ids)
        for session_id in linux_repo.get("sessionIds", []):
            if session_id not in ids:
                ids.append(session_id)
        log(f"Linux repo-sessionök a Windows repo-workspace-be: +{len(ids) - before}")
        # A session-fájlok a Windows D-repo slugjába kerülnek (lásd prepare).

    linux_default = (linux_ws.get("tables", {}).get("workspaces", {}) or {}).get(LINUX_DEFAULT_WORKSPACE)
    if linux_default:
        entry = json.loads(json.dumps(linux_default))
        entry["title"] = "Linux default (Linux-only)"
        tables[LINUX_DEFAULT_WORKSPACE] = entry
        log("Linux default workspace bevéve (Linux-only jelöléssel)")

    ids = []
    for workspace_id in global_.get("workspaceIds", []):
        if workspace_id in (LINUX_REPO_WORKSPACE,):
            continue
        if workspace_id not in ids:
            ids.append(workspace_id)
    if LINUX_DEFAULT_WORKSPACE not in ids and LINUX_DEFAULT_WORKSPACE in tables:
        ids.append(LINUX_DEFAULT_WORKSPACE)
    if WINDOWS_REPO_WORKSPACE not in ids:
        ids.insert(0, WINDOWS_REPO_WORKSPACE)
    global_["workspaceIds"] = ids
    global_["initialized"] = True
    global_["defaultWorkspaceId"] = WINDOWS_REPO_WORKSPACE

    archived = global_.setdefault("archivedSessionIds", [])
    for session_id in (linux_ws.get("global", {}) or {}).get("archivedSessionIds", []) or []:
        if session_id not in archived:
            archived.append(session_id)
    pinned = global_.setdefault("pinnedSessionIds", [])
    for session_id in (linux_ws.get("global", {}) or {}).get("pinnedSessionIds", []) or []:
        if session_id not in pinned:
            pinned.append(session_id)
    return merged, tables


def prepare(args: argparse.Namespace) -> int:
    for home, name in ((LINUX_HOME, "Linux"), (WINDOWS_HOME, "Windows")):
        if not (home / "storages" / "workspace.json").exists():
            die(f"a(z) {name} workspace.json nem található: {home}")
    linux_ws_path = LINUX_HOME / "storages" / "workspace.json"
    windows_ws_path = WINDOWS_HOME / "storages" / "workspace.json"
    linux_ws = read_ws(linux_ws_path)
    windows_ws = read_ws(windows_ws_path)
    merged, tables = merge_workspaces(linux_ws, windows_ws)

    SHARED.mkdir(parents=True, exist_ok=True)
    for sub in ("sessions", "storages", "attachments"):
        (SHARED / sub).mkdir(parents=True, exist_ok=True)

    # 1) Windows sessionök, storages, attachments.
    log("Windows sessionök másolása (ez lehet nagy, ~900 MB)…")
    copy_sessions(WINDOWS_HOME / "sessions", SHARED / "sessions")
    log("Windows storages másolása…")
    copy_tree(WINDOWS_HOME / "storages", SHARED / "storages")
    if not args.skip_attachments:
        log("Windows attachments másolása (ez lehet nagy, ~1,3 GB)…")
        copy_tree(WINDOWS_HOME / "attachments", SHARED / "attachments")

    # 2) Linux sessionök, storages, attachments.
    log("Linux sessionök másolása…")
    copy_sessions(LINUX_HOME / "sessions", SHARED / "sessions")
    copy_tree(LINUX_HOME / "storages", SHARED / "storages")
    copy_tree(LINUX_HOME / "attachments", SHARED / "attachments")

    # 3) A Linux repo-sessionök a Windows D-repo slugjába (a 0.2.2 a workspace
    #    path-slugjában keresi őket; a cwd-jük /mnt/... marad, a Windows a
    #    C:\mnt\fagylalt junctionnel oldja fel).
    log("Linux repo-sessionök átemelése a Windows D-repo slugba…")
    moved = copy_sessions(LINUX_HOME / "sessions", SHARED / "sessions", LINUX_REPO_SLUG)
    log(f"átemelt Linux repo-session: {moved}")
    # A Windows D-repo slugban lévő sessionök már a helyükön vannak.

    # 4) A közös workspace.json (a session_projcache-t a 0.2.2 újraépíti).
    write_json(SHARED / "storages" / "workspace.json", merged)

    # 5) Linux path-aliasok a Windows meghajtóbetűs útjaihoz. A prepare
    #    sandboxban futhat, ahol a ~/.local/state írásvédett; ilyenkor a shell
    #    pótolja induláskor (ugyanazt a store-t olvassa).
    try:
        aliases = make_aliases(tables)
        log(f"Linux path-alias symlink: {aliases} (hely: {ALIAS_DIR})")
    except OSError as error:
        log(f"a path-aliasok most nem készültek el ({error}); a shell induláskor pótolja")

    # 6) Rövid összegzés.
    log(f"kész: {SHARED}")
    log(f"workspace-ek: {len(tables)}; session-könyvtárak: {sum(1 for _ in (SHARED / 'sessions').iterdir())}")
    log("A Linux ~/.dsh még NEM lett átcserélve; futtasd: python3 linux/share-history.py activate")
    return 0


def status() -> int:
    print(f"shared: {SHARED} ({'van' if SHARED.exists() else 'nincs'})")
    for sub in ("sessions", "storages", "attachments"):
        path = SHARED / sub
        count = sum(1 for _ in path.iterdir()) if path.is_dir() else 0
        print(f"  {sub}: {count} bejegyzés")
    ws_path = SHARED / "storages" / "workspace.json"
    if ws_path.exists():
        ws = read_ws(ws_path)
        tables = ws.get("tables", {}).get("workspaces", {}) or {}
        print(f"  workspace-ek: {len(tables)}")
        for workspace_id, workspace in tables.items():
            print(f"    {workspace_id} | {workspace.get('path')} | {len(workspace.get('sessionIds', []))} session")
    print(f"alias dir: {ALIAS_DIR} ({sum(1 for _ in ALIAS_DIR.iterdir()) if ALIAS_DIR.is_dir() else 0} symlink)")
    for name in ("sessions", "storages", "attachments"):
        path = LINUX_HOME / name
        kind = "symlink" if path.is_symlink() else ("dir" if path.is_dir() else "nincs")
        print(f"  ~/.dsh/{name}: {kind} -> {os.readlink(path) if path.is_symlink() else ''}")
    return 0


def dsh_processes() -> list[str]:
    """A saját DSH_HOME-ot használó, futó node folyamatok (best effort)."""
    found = []
    home = LINUX_HOME.expanduser().resolve()
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmdline = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace")
            environ = (entry / "environ").read_bytes().split(b"\0")
        except OSError:
            continue
        if "dsh" not in cmdline:
            continue
        env_home = ""
        for item in environ:
            if item.startswith(b"DSH_HOME="):
                env_home = item.split(b"=", 1)[1].decode("utf-8", "replace")
        effective = Path(env_home).expanduser() if env_home else (Path.home() / ".dsh")
        try:
            if effective.resolve() != home:
                continue
        except OSError:
            continue
        # Csak node-alapú DSH-harness (a shell saját python3 .../dsh_shell.py
        # folyamata ne számítson, különben az aktiválás mindig elutasítaná).
        if re.search(r"(^|[/\\])node(\.exe)?(\s|$)", cmdline) or re.search(r"(^|\s)\S*/dsh(\s|$)", cmdline):
            found.append(f"{entry.name}: {cmdline[:200]}")
    return found


def activate(args: argparse.Namespace) -> int:
    if not (SHARED / "storages" / "workspace.json").exists():
        die("nincs kész közös store; előbb: python3 linux/share-history.py prepare")
    if args.rollback:
        return rollback(Path(args.rollback))
    running = dsh_processes()
    if running and not args.force:
        print("[share-history] futó DSH-folyamat(ok) használják a ~/.dsh-t:", file=sys.stderr)
        for item in running:
            print("  " + item, file=sys.stderr)
        die("zárd be őket, vagy használd a --force kapcsolót (a futó sessionök megszakadhatnak)")
    if not LINUX_HOME.is_dir():
        die(f"nincs ~/.dsh: {LINUX_HOME}")

    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = BACKUP_ROOT / f"pre-shared-{stamp}"
    backup.mkdir(parents=True, exist_ok=True)
    log(f"mentés: {backup}")
    for name in ("sessions", "storages", "attachments"):
        src = LINUX_HOME / name
        if src.is_symlink():
            log(f"~/.dsh/{name} már symlink; kihagyva")
            continue
        if not src.exists():
            continue
        # A legfrissebb helyi tartalom beolvasztása a shared store-ba.
        # A storages/workspace.json a KÖZÖS, összefésült regiszter: azt nem
        # írhatja felül a Linux régi 2-workspace-es változata. A session_projcache
        # és egyéb gyorsítótár másolható (a 0.2.2 újraépíti).
        log(f"~/.dsh/{name} szinkronizálása a shared store-ba…")
        if name == "storages":
            for item in src.iterdir():
                if item.name == "workspace.json":
                    continue
                target = SHARED / name / item.name
                if item.is_dir():
                    copy_tree(item, target)
                else:
                    shutil.copy2(item, target)
        else:
            copy_tree(src, SHARED / name)
        shutil.move(str(src), str(backup / name))
        os.symlink(SHARED / name, src, target_is_directory=True)
        log(f"~/.dsh/{name} -> {SHARED / name}")
    log("aktiválva. A következő DSH-indítás a közös store-t használja.")
    return 0


def rollback(backup: Path) -> int:
    if not backup.is_dir():
        die(f"nincs ilyen mentés: {backup}")
    for name in ("sessions", "storages", "attachments"):
        link = LINUX_HOME / name
        saved = backup / name
        if link.is_symlink():
            link.unlink()
        if link.is_dir() and not link.is_symlink():
            shutil.rmtree(link)
        if saved.exists():
            shutil.move(str(saved), str(link))
    log(f"visszaállítva: {backup}")
    return 0


def main() -> int:
    global LINUX_HOME
    parser = argparse.ArgumentParser(description="Közös Windows/Linux DSH history store")
    sub = parser.add_subparsers(dest="command", required=True)
    p_prepare = sub.add_parser("prepare", help="közös store létrehozása/összefésülése")
    p_prepare.add_argument("--skip-attachments", action="store_true", help="a nagy attachments másolás kihagyása")
    p_prepare.add_argument("--dsh-home", default="", help="a Linux DSH-ház (alap: ~/.dsh)")
    p_prepare.set_defaults(func=prepare)
    p_status = sub.add_parser("status", help="állapot")
    p_status.add_argument("--dsh-home", default="", help="a Linux DSH-ház (alap: ~/.dsh)")
    p_status.set_defaults(func=lambda _a: status())
    p_activate = sub.add_parser("activate", help="a Linux ~/.dsh átcserélése a közös store-ra")
    p_activate.add_argument("--force", action="store_true", help="futó DSH-folyamat ellenére is")
    p_activate.add_argument("--rollback", default="", help="mentés visszaállítása")
    p_activate.add_argument("--dsh-home", default="", help="a Linux DSH-ház (alap: ~/.dsh)")
    p_activate.set_defaults(func=activate)
    args = parser.parse_args()
    if getattr(args, "dsh_home", ""):
        LINUX_HOME = Path(args.dsh_home).expanduser()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# ============================================================================
#  dsh_shell.py — a Linux-os DSH asztali héja (a Windows-os DshTray.exe +
#  DshWindow.exe Linux-megfelelője).
#
#  MIÉRT: Windowson a natív tálca + WPF/WebView2 ablak adja a 2×3 paneles
#  felületet. Linuxon ez nem portolható; itt PySide6 + QtWebEngine (Chromium)
#  adja ugyanazt:
#
#    * 2 munkaasztal (app-szintű, nem KDE-virtual-desktop): mindegyik egy
#      maximalizált ablak, benne 3 egymás melletti panel;
#    * minden panel saját perzisztens QWebEngineProfile — külön süti, tároló és
#      workspace-választás, pontosan mint a Windows-os WebView2 paneleknél;
#    * rendszertálca-icon (QSystemTrayIcon → KDE StatusNotifierItem) menüvel:
#      megnyitás, munkaasztal-váltás, 1–6 panel, harness-újraindítás, naplók,
#      kilépés;
#    * a shell indítja és felügyeli a `dsh --profile dsh` motort, a token URL-t
#      a stdoutból olvassa (0.2.2-n a `~/.dsh/dsh-web/harness.log` már nincs),
#      és a `state/harness.url`-ba írja — ugyanoda, ahonnan a UI-extras plugin
#      és a `restart-node.js` olvassa;
#    * a plain `dsh web` profil érintetlen: ez a shell a külön `dsh` profilt
#      indítja, így a fallback mindig megmarad.
#
#  HASZNÁLAT
#    python3 linux/shell/dsh_shell.py                 # tálca + ablak (saját motor)
#    python3 linux/shell/dsh_shell.py --autostart     # login után (KDE autostart)
#    python3 linux/shell/dsh_shell.py --url <URL>     # külső motorhoz csatlakozás
#    python3 linux/shell/dsh_shell.py --smoke 15      # offscreen füstteszt
#
#  A shell a DSH sandboxán KÍVÜL fusson (KDE autostart / Konsole), különben a
#  Wayland/QtWebEngine nem érhető el.
# ============================================================================
import argparse
import json
import os
import re
import shutil
import socket
import subprocess  # noqa: F401  (a fallback/napló-út használhatja)
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

# A QtWebEngine a QApplication ELŐTT kéri ezt.
from PySide6.QtCore import QCoreApplication, QLockFile, QObject, QProcess, QProcessEnvironment, QTimer, Qt, QUrl, Signal
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtGui import QAction, QActionGroup, QColor, QCloseEvent, QDesktopServices, QFont, QGuiApplication, QIcon, QPainter, QPixmap
from PySide6.QtWidgets import QApplication, QHBoxLayout, QMainWindow, QMenu, QSplitter, QSystemTrayIcon, QWidget
from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile
from PySide6.QtWebEngineWidgets import QWebEngineView

QCoreApplication.setAttribute(Qt.ApplicationAttribute.AA_ShareOpenGLContexts, True)

APP_NAME = "DeepSeek Harness"
APP_ID = "dsh-shell"
VERSION = "0.4.0"


def repo_root() -> Path:
    """A repó gyökere (linux/shell/dsh_shell.py → repo)."""
    override = os.environ.get("DSH_REPO")
    if override:
        return Path(override).expanduser().resolve()
    return Path(__file__).resolve().parents[2]


REPO = repo_root()
STATE_DIR = Path(os.environ.get("DSH_SHELL_STATE", Path.home() / ".local" / "state" / "dsh-linux")).expanduser()
DATA_DIR = Path(os.environ.get("DSH_SHELL_DATA", Path.home() / ".local" / "share" / "dsh-shell")).expanduser()
SHARED_DIR = REPO / ".dsh-shared"
ALIAS_DIR = STATE_DIR / "aliases"
CONFIG_PATH = DATA_DIR / "shell.json"


def ensure_shared_aliases() -> int:
    """A közös workspace-regiszter Windows-útjaihoz Linux symlinkek.

    A DSH-t a path-alias könyvtárból (cwd) indítjuk, ezért a D:\\... alakú
    workspace/session-cwd-ek Linuxon is feloldhatók. A ~/.local/state írható a
    shell folyamatból (a prepare sandboxból nem feltétlenül).
    """
    ws_path = SHARED_DIR / "storages" / "workspace.json"
    if not ws_path.is_file():
        return 0
    try:
        data = json.loads(ws_path.read_text(encoding="utf-8"))
        tables = data.get("tables", {}).get("workspaces", {}) or {}
    except (OSError, ValueError) as error:
        log(f"shared workspace olvasási hiba: {error}")
        return 0
    try:
        ALIAS_DIR.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        log(f"alias könyvtár nem hozható létre: {error}")
        return 0
    count = 0
    for workspace in tables.values():
        path = str(workspace.get("path") or "")
        target = None
        if path.startswith("D:\\"):
            target = "/mnt/fagylalt/" + path[3:].replace("\\", "/")
        elif path.startswith("C:\\"):
            target = "/run/media/svandor/Windows/" + path[3:].replace("\\", "/")
        if target is None:
            continue
        link = ALIAS_DIR / path
        try:
            if link.is_symlink() or link.exists():
                try:
                    if Path(target).exists() and link.resolve() == Path(target).resolve():
                        count += 1
                        continue
                except OSError:
                    pass
                link.unlink()
            link.symlink_to(target, target_is_directory=True)
            count += 1
        except OSError as error:
            log(f"alias hiba {path!r}: {error}")
    if count:
        log(f"shared path-alias: {count} symlink ({ALIAS_DIR})")
    return count
LAYOUT_DIR = DATA_DIR / "layouts"
PROFILE_DIR = DATA_DIR / "profiles"
HARNESS_LOG = STATE_DIR / "harness.log"
HARNESS_ERR = STATE_DIR / "harness.err.log"
HARNESS_URL = STATE_DIR / "harness.url"
HARNESS_PID = STATE_DIR / "harness.pid"
SHELL_LOG = STATE_DIR / "shell.log"
RESTART_REQUEST = STATE_DIR / "restart-request"
TRAY_PID = STATE_DIR / "tray.pid"
TRAY_HEARTBEAT = STATE_DIR / "tray.heartbeat"

DEFAULT_CONFIG = {
    "port": 3080,
    "profile": "dsh",
    "panes": 6,
    "desktop": 1,
    "maximized": True,
    "minimized": False,
    "sync_sessions": True,
    "robot": False,
    "robotUrl": "http://127.0.0.1:4180/",
    "last_session": "",
    "last_group": "",
    "last_title": "",
}

LOADING_HTML = """<!doctype html><html><head><meta charset="utf-8"><style>
html,body{height:100%;margin:0;background:#151517;color:#d7d7db;
font:14px system-ui,sans-serif;display:flex;align-items:center;justify-content:center}
.box{text-align:center;opacity:.85}.dot{font-size:22px;letter-spacing:4px}
small{color:#8b8b93;display:block;margin-top:10px}
</style></head><body><div class="box"><div class="dot">DeepSeek Harness</div>
<small>a motor indul…</small></div></body></html>"""

# A DSH 0.2.2 session-sora: data-row-key="session:<id>", aria-selected. A csoport
# data-row-key="workspace:<id>" (a csoport fejlécén). A panelek session-választását
# ezen a DOM-on keresztül szinkronizáljuk (a UI-nak nincs publikus "open session" API-ja).
SESSION_SELECT_JS = """(() => {
  let row = document.querySelector('[data-row-key^="session:"][aria-selected="true"]');
  if (!row) row = document.querySelector('[data-row-key^="session:"][class*="selected"]');
  if (!row) return null;
  const key = row.getAttribute('data-row-key') || '';
  if (!key.startsWith('session:')) return null;
  const group = row.closest('[data-row-key^="workspace:"]');
  const titleNode = row.querySelector('[class*="title"]');
  const title = ((titleNode && titleNode.textContent) || row.textContent || '')
    .trim().replace(/\\s+/gu, ' ').slice(0, 120);
  return JSON.stringify({ key, group: group ? group.getAttribute('data-row-key') : '', title });
})()"""

SESSION_OPEN_JS = """(() => {
  const key = __KEY__;
  const group = __GROUP__;
  const title = __TITLE__;
  const row = document.querySelector('[data-row-key="' + CSS.escape(key) + '"]');
  if (row) {
    row.scrollIntoView({ block: 'nearest' });
    row.click();
    return 'clicked';
  }
  if (group) {
    const g = document.querySelector('[data-row-key="' + CSS.escape(group) + '"]');
    const t = g && (g.getAttribute('aria-expanded') === 'false'
      ? g
      : g.querySelector('[aria-expanded="false"]'));
    if (t) { t.click(); return 'expanded'; }
  }
  const collapsed = [...document.querySelectorAll('[data-row-key^="workspace:"][aria-expanded="false"]')];
  if (collapsed.length > 0) {
    for (const groupRow of collapsed) groupRow.click();
    return 'expanded-all';
  }
  // Ha a session sora nem renderelődik (pl. összecsukott/üres csoport), a
  // beépített kereséssel nyitjuk meg a címe alapján.
  if (title) {
    const searchButton = [...document.querySelectorAll('button[aria-expanded="false"]')].find((b) =>
      /keres|search/iu.test((b.getAttribute('aria-label') || '') + ' ' + (b.title || '')));
    if (searchButton) { searchButton.click(); return 'search-open'; }
    const input = [...document.querySelectorAll('input')].find((i) =>
      /keres|search/iu.test((i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || '')));
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, title);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return 'search-set';
    }
  }
  return 'not-found';
})()"""


# ── naplózás ────────────────────────────────────────────────────────────────
def _ensure_dirs() -> None:
    for directory in (STATE_DIR, DATA_DIR, LAYOUT_DIR, PROFILE_DIR):
        directory.mkdir(parents=True, exist_ok=True)


def log(message: str) -> None:
    line = f"[{datetime.now().isoformat(timespec='seconds')}] {message}\n"
    try:
        _ensure_dirs()
        if SHELL_LOG.exists() and SHELL_LOG.stat().st_size > 2_000_000:
            os.replace(SHELL_LOG, STATE_DIR / "shell.log.1")
        with SHELL_LOG.open("a", encoding="utf-8") as handle:
            handle.write(line)
    except OSError:
        pass
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except OSError:
        pass


def read_json(path: Path, fallback: dict) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else dict(fallback)
    except (OSError, ValueError):
        return dict(fallback)


def write_json(path: Path, data: dict) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, path)
    except OSError as error:
        log(f"config write failed: {error}")


def write_secret(path: Path, text: str) -> None:
    """A token-URL nem világi olvasható: 0600."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(text, encoding="ascii")
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except OSError as error:
        log(f"state write failed: {error}")


def port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def url_is_live(url: str) -> bool:
    """A token-URL él-e? 200 = a token érvényes; 401 = él, de a token elavult."""
    try:
        with urllib.request.urlopen(url, timeout=3) as response:  # noqa: S310 (helyi URL)
            return int(response.status) == 200
    except (urllib.error.URLError, ValueError, OSError):
        return False


# ── ikon ───────────────────────────────────────────────────────────────────
def make_icon() -> QIcon:
    candidate = REPO / "assets" / "dsh.ico"
    if candidate.exists():
        icon = QIcon(str(candidate))
        if not icon.isNull():
            return icon
    pixmap = QPixmap(64, 64)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
    painter.setBrush(QColor("#3b6ea8"))
    painter.setPen(Qt.PenStyle.NoPen)
    painter.drawRoundedRect(2, 2, 60, 60, 14, 14)
    painter.setPen(QColor("#ffffff"))
    painter.setFont(QFont("DejaVu Sans", 22, QFont.Weight.Bold))
    painter.drawText(pixmap.rect(), Qt.AlignmentFlag.AlignCenter, "DS")
    painter.end()
    return QIcon(pixmap)


# ── a motor felügyelete ─────────────────────────────────────────────────────
class HarnessSupervisor(QObject):
    """`dsh --profile <profile>` indítása, token-URL kiolvasása, felügyelet."""

    url_changed = Signal(str)
    failed = Signal(str)

    def __init__(self, shell: "Shell") -> None:
        super().__init__(shell)
        self.shell = shell
        self.proc = QProcess(self)
        self.proc.setProcessChannelMode(QProcess.ProcessChannelMode.MergedChannels)
        self.proc.readyReadStandardOutput.connect(self._read)
        self.proc.finished.connect(self._finished)
        self.proc.errorOccurred.connect(self._error)
        self.buffer = ""
        self.url = ""
        self.port = int(shell.config.get("port", 3080))
        self.attempts = 0
        self.stopping = False
        self._started_at = 0.0
        self._timeout = QTimer(self)
        self._timeout.setSingleShot(True)
        self._timeout.timeout.connect(self._token_timeout)

    # -- indítás ------------------------------------------------------------
    def start(self) -> None:
        if self.proc.state() != QProcess.ProcessState.NotRunning:
            return
        if self._attach_if_live():
            return
        dsh = shutil.which("dsh")
        if dsh is None:
            self.failed.emit("nincs `dsh` a PATH-on — telepítsd: npm i -g @deepseek-ai/dsh")
            return
        self.port = self._choose_port()
        aliases = ensure_shared_aliases()
        alias_repo = ALIAS_DIR / "D:\\Szerver\\Deepseek Harness"
        use_alias = aliases > 0 and alias_repo.exists()
        environment = QProcessEnvironment.systemEnvironment()
        environment.insert("DSH_PROFILE", str(self.shell.config.get("profile", "dsh")))
        environment.insert("DSH_STATE_DIR", str(STATE_DIR))
        environment.insert("NODE_OPTIONS", "--max-old-space-size=8192")
        environment.insert(
            "DSH_WORKSPACE",
            "D:\\Szerver\\Deepseek Harness" if use_alias else str(REPO),
        )
        if self.shell.dsh_home:
            environment.insert("DSH_HOME", self.shell.dsh_home)
        self.proc.setProcessEnvironment(environment)
        self.proc.setWorkingDirectory(str(ALIAS_DIR if use_alias else REPO))
        self.buffer = ""
        self._started_at = time.time()
        self._open_harness_log()
        self.proc.start(dsh, ["--profile", str(self.shell.config.get("profile", "dsh")), "--no-open", "--port", str(self.port)])
        log(f"harness indítás: profile={self.shell.config.get('profile')} port={self.port} pid={self.proc.processId()}")
        self._timeout.start(35_000)

    def _choose_port(self) -> int:
        wanted = int(self.shell.config.get("port", 3080))
        if port_free(wanted):
            return wanted
        for candidate in range(wanted + 1, wanted + 20):
            if port_free(candidate):
                log(f"a(z) {wanted} foglalt, a harness a(z) {candidate} porton indul")
                return candidate
        picked = free_port()
        log(f"a(z) {wanted} és a szomszédai foglaltak, a harness a(z) {picked} porton indul")
        return picked

    def _open_harness_log(self) -> None:
        try:
            if HARNESS_LOG.exists() and HARNESS_LOG.stat().st_size > 5_000_000:
                os.replace(HARNESS_LOG, STATE_DIR / "harness.log.1")
        except OSError:
            pass

    def _attach_if_live(self) -> bool:
        """Ha egy korábbi token-URL él, csatlakozunk (nincs második motor)."""
        try:
            previous = HARNESS_URL.read_text(encoding="ascii").strip()
        except OSError:
            return False
        if not previous.startswith("http://127.0.0.1:") or "token=" not in previous:
            return False
        if not url_is_live(previous):
            return False
        self.url = previous
        self.port = int(previous.split(":", 2)[2].split("/", 1)[0])
        log(f"élő Harness-hez csatlakozás: port={self.port}")
        self.url_changed.emit(previous)
        return True

    # -- kimenet ------------------------------------------------------------
    def _read(self) -> None:
        chunk = bytes(self.proc.readAllStandardOutput()).decode("utf-8", "replace")
        if not chunk:
            return
        self.buffer += chunk
        try:
            with HARNESS_LOG.open("a", encoding="utf-8") as handle:
                handle.write(chunk)
        except OSError:
            pass
        for line in self.buffer.splitlines():
            match = re.search(r"dsh web:\s+(http://\S+)", line)
            if not match:
                continue
            url = match.group(1).rstrip(").,;")
            if url == self.url:
                continue
            self.url = url
            self.attempts = 0
            self._timeout.stop()
            write_secret(HARNESS_URL, url)
            write_secret(HARNESS_PID, str(self.proc.processId()))
            log("token URL megérkezett")
            self.url_changed.emit(url)

    # -- hibák / újraindítás -------------------------------------------------
    def _token_timeout(self) -> None:
        if self.url or self.proc.state() == QProcess.ProcessState.NotRunning:
            return
        log("35 s alatt nem jött token — a motort leállítom és újrapróbálom")
        self.proc.terminate()
        if not self.proc.waitForFinished(5000):
            self.proc.kill()

    def _finished(self, code: int, status: QProcess.ExitStatus) -> None:  # noqa: ARG002
        if self.stopping:
            return
        log(f"a harness kilépett (code={code})")
        self.url = ""
        try:
            HARNESS_URL.unlink(missing_ok=True)
        except OSError:
            pass
        self.attempts += 1
        if self.attempts > 5:
            self.failed.emit("a harness ötször egymás után nem indult el — lásd a naplót")
            return
        delay = (2, 4, 8, 16, 30)[min(self.attempts - 1, 4)]
        log(f"újraindítás {delay} s múlva (próba {self.attempts}/5)")
        QTimer.singleShot(delay * 1000, self.start)

    def _error(self, error: QProcess.ProcessError) -> None:  # noqa: ARG002
        log(f"QProcess hiba: {error}")
        if self.proc.state() == QProcess.ProcessState.NotRunning:
            self.failed.emit("a harness folyamat nem indult el (dsh hiányzik vagy hibás profil)")

    def restart(self) -> None:
        if self.url and self.proc.state() == QProcess.ProcessState.NotRunning:
            # Külső motorhoz csatlakoztunk: azt nem tudjuk leállítani.
            log("külső Harness-hez csatlakozva — újraindítás helyett indítsd újra kézzel")
            self._attach_if_live()
            return
        log("harness újraindítás kérve")
        self.stopping = True
        self.url = ""
        try:
            HARNESS_URL.unlink(missing_ok=True)
        except OSError:
            pass
        if self.proc.state() != QProcess.ProcessState.NotRunning:
            self.proc.terminate()
            if not self.proc.waitForFinished(6000):
                self.proc.kill()
                self.proc.waitForFinished(2000)
        self.stopping = False
        self.attempts = 0
        QTimer.singleShot(700, self.start)

    def stop(self) -> None:
        self.stopping = True
        self._timeout.stop()
        if self.proc.state() != QProcess.ProcessState.NotRunning:
            self.proc.terminate()
            if not self.proc.waitForFinished(6000):
                self.proc.kill()
                self.proc.waitForFinished(2000)
        self.stopping = False


# ── egy 3 paneles ablak ─────────────────────────────────────────────────────
class PanePage(QWebEnginePage):
    def __init__(self, profile: QWebEngineProfile, parent: QObject, logger) -> None:
        super().__init__(profile, parent)
        self._logger = logger

    def javaScriptConsoleMessage(self, level, message, line, source) -> None:  # noqa: N802
        # A DSH UI néha természetes 401/WS-hibákat logol; csak a lényeget.
        text = str(message)
        if len(text) > 300:
            text = text[:300] + "…"
        self._logger(f"js[{level}] {text} ({source}:{line})")


class PaneWindow(QMainWindow):
    """Egy munkaasztal: 3 egymás melletti DSH-kliens.

    A 6 panel egyetlen közös QWebEngineProfile-t használ (közös süti és
    localStorage), ezért ugyanazt a workspace-/session-listát látják; a
    kiválasztott sessiont a shell a session-sor DOM-ján keresztül szinkronizálja.
    """

    def __init__(self, shell: "Shell", desktop: int) -> None:
        super().__init__()
        self.shell = shell
        self.desktop = desktop
        self.force_close = False
        self.token_url = ""
        self.profiles: list[QWebEngineProfile] = []
        self.views: list[QWebEngineView] = []
        self.setWindowTitle(f"{APP_NAME} — {desktop}")
        self.setWindowIcon(shell.icon)
        central = QWidget(self)
        layout = QHBoxLayout(central)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        self.splitter = QSplitter(Qt.Orientation.Horizontal, central)
        self.splitter.setChildrenCollapsible(False)
        self.splitter.setHandleWidth(4)
        layout.addWidget(self.splitter)
        self.setCentralWidget(central)
        self.setMinimumSize(640, 480)
        for index in range(3):
            profile = self._make_profile(index)
            view = QWebEngineView(self.splitter)
            page = PanePage(profile, view, log)
            view.setPage(page)
            view.page().setBackgroundColor(QColor("#151517"))
            view.loadFinished.connect(lambda ok, i=index: self._on_load(ok, i))
            view.renderProcessTerminated.connect(lambda status, code, i=index: log(f"desktop {desktop} pane {i + 1}: render process terminated ({status}, {code})"))
            self.splitter.addWidget(view)
            self.views.append(view)
        self.splitter.setSizes([420, 420, 420])
        self._load_layout()
        self.splitter.splitterMoved.connect(lambda *_: self._save_layout())
        for view in self.views:
            view.setHtml(LOADING_HTML)
        self._apply_layout()

    # -- profilok -----------------------------------------------------------
    def _make_profile(self, index: int) -> QWebEngineProfile:  # noqa: ARG002
        # Egyetlen közös profil: a panelek ugyanazt a sütit/localStorage-ot
        # használják, ezért ugyanaz a workspace/session-lista. A kiválasztott
        # sessiont a Shell session-szinkronja tartja egyben.
        self.profiles.append(self.shell.shared_profile)
        return self.shell.shared_profile

    # -- token --------------------------------------------------------------
    def load_token(self, url: str) -> None:
        if not url:
            return
        self.token_url = url
        for view in self.views:
            view.setUrl(QUrl(url))

    def reload_token(self) -> None:
        if self.token_url:
            self.load_token(self.token_url)

    def _on_load(self, ok: bool, index: int) -> None:
        view = self.views[index]
        log(f"desktop {self.desktop} pane {index + 1}: loadFinished={ok} url={view.url().toString()[:80]}")

    # -- láthatóság / panelek ----------------------------------------------
    def _apply_layout(self) -> None:
        visible = self.shell.panes_for_desktop(self.desktop)
        for index, view in enumerate(self.views):
            view.setVisible(index < visible)
        if self.shell.config.get("maximized", True):
            self.setWindowState(self.windowState() | Qt.WindowState.WindowMaximized)
        else:
            self.setWindowState(self.windowState() & ~Qt.WindowState.WindowMaximized)

    def apply_panes(self) -> None:
        self._apply_layout()

    def _layout_path(self) -> Path:
        return LAYOUT_DIR / f"desktop{self.desktop}.json"

    def _load_layout(self) -> None:
        data = read_json(self._layout_path(), {})
        sizes = data.get("sizes")
        if isinstance(sizes, list) and len(sizes) == 3 and all(isinstance(value, int) and value > 0 for value in sizes):
            self.splitter.setSizes(sizes)

    def _save_layout(self) -> None:
        write_json(self._layout_path(), {"sizes": self.splitter.sizes()})

    # -- ablak --------------------------------------------------------------
    def show_window(self) -> None:
        self._apply_layout()
        if self.shell.config.get("maximized", True):
            self.showMaximized()
        else:
            self.resize(1500, 900)
            self.show()
        self.raise_()
        self.activateWindow()

    def closeEvent(self, event: QCloseEvent) -> None:  # noqa: N802
        if self.force_close:
            event.accept()
            return
        # A Bezárás csak elrejti: a tálca és a motor fusson tovább.
        event.ignore()
        self.hide()
        log(f"desktop {self.desktop}: ablak elrejtve")


# ── robot panel (a Windows-os „4. felület”) ───────────────────────────────
class RobotWindow(QMainWindow):
    """Külön ablak a 4180-as robot panelnek (a Windows tray 4. felülete)."""

    def __init__(self, shell: "Shell") -> None:
        super().__init__()
        self.shell = shell
        self.force_close = False
        self.setWindowTitle(f"{APP_NAME} — Robot")
        self.setWindowIcon(shell.icon)
        self.setMinimumSize(480, 360)
        storage = DATA_DIR / "robot-profile"
        storage.mkdir(parents=True, exist_ok=True)
        (storage / "cache").mkdir(parents=True, exist_ok=True)
        self.profile = QWebEngineProfile("dsh-robot", self)
        self.profile.setPersistentStoragePath(str(storage))
        self.profile.setCachePath(str(storage / "cache"))
        self.profile.setPersistentCookiesPolicy(QWebEngineProfile.PersistentCookiesPolicy.ForcePersistentCookies)
        self.view = QWebEngineView(self)
        self.view.setPage(PanePage(self.profile, self.view, log))
        self.view.page().setBackgroundColor(QColor("#151517"))
        self.view.load(QUrl(str(shell.config.get("robotUrl", "http://127.0.0.1:4180/"))))
        self.setCentralWidget(self.view)
        self.resize(1200, 800)

    def show_window(self) -> None:
        self.show()
        self.raise_()
        self.activateWindow()

    def closeEvent(self, event: QCloseEvent) -> None:  # noqa: N802
        if self.force_close:
            event.accept()
            return
        event.ignore()
        self.hide()
        log("robot panel: ablak elrejtve")


# ── a shell ────────────────────────────────────────────────────────────────
class Shell(QObject):
    def __init__(self, app: QApplication, args: argparse.Namespace) -> None:
        super().__init__(app)
        self.app = app
        self.args = args
        self.dsh_home = args.dsh_home
        self.config = read_json(CONFIG_PATH, DEFAULT_CONFIG)
        for key, value in DEFAULT_CONFIG.items():
            self.config.setdefault(key, value)
        self.config["port"] = int(args.port or self.config.get("port", 3080))
        self.config["profile"] = args.profile or self.config.get("profile", "dsh")
        if args.panes:
            self.config["panes"] = max(1, min(6, int(args.panes)))
        self.icon = make_icon()
        self.token_url = ""
        self.windows: dict[int, PaneWindow] = {}
        self.tray: QSystemTrayIcon | None = None
        self.menu: QMenu | None = None
        self.lock = QLockFile(str(DATA_DIR / "shell.lock"))
        self.lock_ok = self.lock.tryLock(100)
        self.server: QLocalServer | None = None
        try:
            self._restart_seen = RESTART_REQUEST.stat().st_mtime
        except OSError:
            self._restart_seen = 0.0
        self.supervisor = HarnessSupervisor(self)
        self._ensure_shared_store()
        # Egyetlen közös böngészőprofil a 6 panelhez: azonos süti/localStorage,
        # ezért azonos workspace-/session-lista. A session-választást a
        # session-szinkron tartja egyben (DOM-szinten, mert nincs publikus API).
        profile_dir = DATA_DIR / "profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        (profile_dir / "cache").mkdir(parents=True, exist_ok=True)
        self.shared_profile = QWebEngineProfile("dsh-shared", self.app)
        self.shared_profile.setPersistentStoragePath(str(profile_dir))
        self.shared_profile.setCachePath(str(profile_dir / "cache"))
        self.shared_profile.setPersistentCookiesPolicy(QWebEngineProfile.PersistentCookiesPolicy.ForcePersistentCookies)
        self._sync_busy = False
        self._sync_results: dict = {}
        self._sync_waiting: set = set()
        self._sync_guard_until = 0.0
        self._sync_active: QWebEngineView | None = None
        self._master_key = str(self.config.get("last_session") or "")
        self._master_group = str(self.config.get("last_group") or "")
        self._master_title = str(self.config.get("last_title") or "")
        self._sync_retry: set[tuple[int, str]] = set()
        self._sync_failed: dict[tuple[int, str], float] = {}
        # Egy panel + session páronként hányszor próbáltuk már megnyitni.
        # Ha a DOM-klikk után sem vált a kijelölés (más workspace, törölt
        # session), a végtelen keresőhurok helyett feladjuk (lásd
        # _open_session_in), különben 1,2 s-onként újranyitja a keresőt.
        self._sync_attempts: dict[tuple[int, str], int] = {}
        self.robot_window: RobotWindow | None = None
        self._make_windows()
        self._make_tray()
        self.supervisor.url_changed.connect(self._on_url)
        self.supervisor.failed.connect(self._on_failed)
        if not self.lock_ok:
            self._notify_existing()
            QTimer.singleShot(0, self.app.quit)
            return
        self._start_ipc()
        self._heartbeat_timer = QTimer(self)
        self._heartbeat_timer.timeout.connect(self._heartbeat)
        self._heartbeat_timer.start(10_000)
        self._session_timer = QTimer(self)
        self._session_timer.timeout.connect(self._poll_session_sync)
        if self.config.get("sync_sessions", True):
            self._session_timer.start(1200)
        self.app.focusChanged.connect(self._focus_changed)
        self._restart_timer = QTimer(self)
        self._restart_timer.timeout.connect(self._watch_restart_request)
        self._restart_timer.start(1_000)
        self._heartbeat()
        if args.url:
            self._on_url(args.url)
        elif not args.no_supervise:
            QTimer.singleShot(300, self.supervisor.start)
        if args.smoke > 0:
            QTimer.singleShot(args.smoke * 1000, self._smoke_dismiss)

    # -- ablakok ------------------------------------------------------------
    def _ensure_shared_store(self) -> None:
        """A közös store aktiválása a shell indulásakor (ha még nincs symlink).

        A share-history.py activate csak akkor cserél, ha nincs más, ugyanazt a
        DSH_HOME-ot használó harness; így a futó sessionök nem szakadnak meg.
        """
        if not (SHARED_DIR / "storages" / "workspace.json").is_file():
            return
        home = Path(self.dsh_home).expanduser() if self.dsh_home else (Path.home() / ".dsh")
        if (home / "sessions").is_symlink():
            return
        script = REPO / "linux" / "share-history.py"
        if not script.is_file():
            return
        try:
            result = subprocess.run(
                [sys.executable, str(script), "activate", "--dsh-home", str(home)],
                capture_output=True, text=True, timeout=300,
            )
            tail = (result.stdout or "").strip().splitlines()[-3:]
            log(f"shared store aktiválás: exit={result.returncode} {' | '.join(tail)} {(result.stderr or '').strip()[-200:]}")
        except (OSError, subprocess.SubprocessError) as error:
            log(f"shared store aktiválás kihagyva: {error}")

    def _make_windows(self) -> None:
        for desktop in (1, 2):
            window = PaneWindow(self, desktop)
            self.windows[desktop] = window
        self.apply_desktop(self.config.get("desktop", 1), show=False)

    def panes_for_desktop(self, desktop: int) -> int:
        total = max(1, min(6, int(self.config.get("panes", 6))))
        if desktop == 1:
            return min(3, total)
        return max(0, total - 3)

    def apply_desktop(self, desktop: int, show: bool = True) -> None:
        desktop = 2 if int(desktop) == 2 and self.panes_for_desktop(2) > 0 else 1
        self.config["desktop"] = desktop
        for index, window in self.windows.items():
            if index == desktop:
                window.apply_panes()
                if show:
                    window.show_window()
                elif not self.args.autostart:
                    window.show_window()
            else:
                window.hide()
        self._sync_menu()
        write_json(CONFIG_PATH, self.config)

    def set_panes(self, total: int) -> None:
        total = max(1, min(6, int(total)))
        self.config["panes"] = total
        if total <= 3:
            self.config["desktop"] = 1
        for window in self.windows.values():
            window.apply_panes()
        self.apply_desktop(self.config["desktop"], show=True)
        write_json(CONFIG_PATH, self.config)

    def show_active(self) -> None:
        self.apply_desktop(self.config.get("desktop", 1), show=True)

    # -- session-szinkron (1–6 panel ugyanazt a sessiont válassza) -----------
    def _all_views(self):
        for window in self.windows.values():
            yield from window.views

    def _focus_changed(self, _old, new) -> None:  # noqa: ANN001
        node = new
        views = set(self._all_views())
        while node is not None:
            if isinstance(node, QWebEngineView) and node in views:
                self._sync_active = node
                return
            node = node.parent()

    def _poll_session_sync(self) -> None:
        if not self.config.get("sync_sessions", True):
            return
        if self._sync_busy or time.monotonic() < self._sync_guard_until:
            return
        views = [view for view in self._all_views() if view.page() is not None and view.isVisible()]
        if not views:
            return
        self._sync_busy = True
        self._sync_results = {}
        self._sync_waiting = set(views)
        for view in views:
            try:
                view.page().runJavaScript(
                    SESSION_SELECT_JS,
                    lambda result, v=view: self._session_result(v, result),
                )
            except RuntimeError:
                self._sync_waiting.discard(view)
        if not self._sync_waiting:
            self._finish_session_sync()
        else:
            # A lassú/beragadt panel ne tartsa örökre foglaltan a szinkront.
            QTimer.singleShot(4000, self._finish_session_sync)

    def _session_result(self, view, result) -> None:
        if not self._sync_busy:
            return
        # A QtWebEngine híd nem feltétlenül ad át JS-objektumot; a
        # SESSION_SELECT_JS ezért JSON-stringet ad vissza.
        if isinstance(result, str):
            text = result.strip()
            if text.startswith("{"):
                try:
                    result = json.loads(text)
                except ValueError:
                    result = None
            else:
                result = None
        entry = None
        if isinstance(result, dict):
            key = str(result.get("key") or "")
            if key.startswith("session:"):
                entry = {
                    "key": key,
                    "group": str(result.get("group") or ""),
                    "title": str(result.get("title") or ""),
                }
        self._sync_results[view] = entry
        self._sync_waiting.discard(view)
        if not self._sync_waiting:
            self._finish_session_sync()

    def _finish_session_sync(self) -> None:
        if not self._sync_busy:
            return
        self._sync_busy = False
        results = dict(self._sync_results)
        active = self._sync_active
        master_key = self._master_key
        master_group = self._master_group
        master_title = self._master_title
        if active in results and results[active] is not None:
            master_key = results[active]["key"]
            master_group = results[active]["group"]
            master_title = results[active].get("title") or master_title
        elif not master_key.startswith("session:"):
            for entry in results.values():
                if entry is not None:
                    master_key = entry["key"]
                    master_group = entry["group"]
                    master_title = entry.get("title") or ""
                    break
        if not master_key.startswith("session:"):
            return
        if (master_key != self._master_key or master_group != self._master_group
                or master_title != self._master_title):
            self._master_key = master_key
            self._master_group = master_group
            self._master_title = master_title
            self.config["last_session"] = master_key
            self.config["last_group"] = master_group
            self.config["last_title"] = master_title
            write_json(CONFIG_PATH, self.config)
            log(f"session-sync master {master_key}")
        targets = [
            view for view, entry in results.items()
            if entry is None or entry["key"] != master_key
        ]
        if targets:
            self._sync_guard_until = time.monotonic() + 2.0
            for view in targets:
                self._open_session_in(view, master_key, master_group, master_title)

    def _open_session_in(self, view, key: str, group: str, title: str = "") -> None:
        # Ha ebben a panelben már nem találtuk a sessiont, ne írjuk felül
        # másodpercenként a keresőmezőt: 30 s szünet.
        if time.monotonic() < self._sync_failed.get((id(view), key), 0.0):
            return
        marker = (id(view), key)
        attempts = self._sync_attempts.get(marker, 0)
        if attempts >= 3:
            # A kereső eredményére kattintottunk, de a kijelölés nem váltott
            # (más workspace, törölt session, vagy a kereső nem azt a sort
            # kattintja). Ilyenkor 10 percig nem próbáljuk újra — enélkül a
            # panel 1,2 s-onként megnyitja a keresőt (mért hurok).
            self._sync_failed[marker] = time.monotonic() + 600.0
            log(f"session-sync: feladva ebben a panelben ({key}, {attempts} próba): {view}")
            return
        self._sync_attempts[marker] = attempts + 1
        script = (
            SESSION_OPEN_JS.replace("__KEY__", json.dumps(key))
            .replace("__GROUP__", json.dumps(group or ""))
            .replace("__TITLE__", json.dumps(title or ""))
        )
        try:
            view.page().runJavaScript(
                script,
                lambda result, v=view: self._propagation_result(result, v, key, group, title),
            )
        except RuntimeError:
            pass

    def _propagation_result(self, result, view, key: str, group: str, title: str = "") -> None:
        log(f"session-sync: {key} -> {result}")
        if result in ("expanded", "expanded-all"):
            marker = (id(view), key)
            if marker not in self._sync_retry:
                self._sync_retry.add(marker)
                QTimer.singleShot(900, lambda: self._open_session_in(view, key, group, title))
        elif result == "search-open":
            QTimer.singleShot(700, lambda: self._open_session_in(view, key, group, title))
        elif result == "search-set":
            QTimer.singleShot(1200, lambda: self._click_search_result(view, key, title))
        elif result == "not-found":
            self._sync_failed[(id(view), key)] = time.monotonic() + 30.0
            log(f"session-sync: a sor nem található ebben a panelben: {view}")

    def _click_search_result(self, view, key: str, title: str) -> None:
        script = """(() => {
  const rows = [...document.querySelectorAll('[role="treeitem"]')]
    .filter((row) => /searchResultRow/.test(row.className || ''));
  const row = rows[0];
  if (!row) return 'no-result';
  row.click();
  return 'result-clicked';
})()"""
        try:
            view.page().runJavaScript(
                script,
                lambda result, v=view: self._search_result_done(result, v, key, title),
            )
        except RuntimeError:
            pass

    def _search_result_done(self, result, view, key: str, title: str) -> None:
        log(f"session-sync: search {key} -> {result}")
        if result == "no-result":
            self._sync_failed[(id(view), key)] = time.monotonic() + 30.0
            marker = (id(view), key, "search")
            if marker not in self._sync_retry:
                self._sync_retry.add(marker)
                QTimer.singleShot(1500, lambda: self._click_search_result(view, key, title))

    def _toggle_sync(self, checked: bool) -> None:
        self.config["sync_sessions"] = bool(checked)
        if checked:
            self._session_timer.start(1200)
            self._poll_session_sync()
        else:
            self._session_timer.stop()
        write_json(CONFIG_PATH, self.config)
        log(f"session-sync: {'be' if checked else 'ki'}")

    # -- robot panel ---------------------------------------------------------
    def _toggle_robot(self, checked: bool) -> None:
        self.config["robot"] = bool(checked)
        if checked:
            if self.robot_window is None:
                self.robot_window = RobotWindow(self)
            self.robot_window.show_window()
        elif self.robot_window is not None:
            self.robot_window.hide()
        write_json(CONFIG_PATH, self.config)
        log(f"robot panel: {'be' if checked else 'ki'}")

    # -- tálca --------------------------------------------------------------
    def _make_tray(self) -> None:
        if not QSystemTrayIcon.isSystemTrayAvailable():
            log("FIGYELEM: nincs rendszertálca — az ablak ettől még használható")
            return
        self.tray = QSystemTrayIcon(self.icon, self.app)
        self.tray.setToolTip(APP_NAME)
        self.menu = QMenu()
        self.tray.setContextMenu(self.menu)
        self.tray.activated.connect(self._tray_activated)
        self.tray.show()
        self._build_menu()

    def _build_menu(self) -> None:
        if self.menu is None:
            return
        self.menu.clear()
        action = self.menu.addAction("Ablak megnyitása")
        action.triggered.connect(self.show_active)

        desktop_menu = self.menu.addMenu("Munkaasztal")
        group = QActionGroup(desktop_menu)
        group.setExclusive(True)
        for number in (1, 2):
            item = QAction(f"{number}. munkaasztal", desktop_menu)
            item.setCheckable(True)
            item.setChecked(int(self.config.get("desktop", 1)) == number)
            item.triggered.connect(lambda _checked=False, n=number: self.apply_desktop(n, show=True))
            group.addAction(item)
            desktop_menu.addAction(item)

        split_menu = self.menu.addMenu("Ablak felosztása")
        split_group = QActionGroup(split_menu)
        split_group.setExclusive(True)
        for count in range(1, 7):
            item = QAction(f"{count} panel", split_menu)
            item.setCheckable(True)
            item.setChecked(int(self.config.get("panes", 6)) == count)
            item.triggered.connect(lambda _checked=False, n=count: self.set_panes(n))
            split_group.addAction(item)
            split_menu.addAction(item)

        robot_action = QAction("Robot panel", self.menu)
        robot_action.setCheckable(True)
        robot_action.setChecked(bool(self.config.get("robot", False)))
        robot_action.triggered.connect(self._toggle_robot)
        self.menu.addAction(robot_action)

        sync_action = QAction("Session-szinkron (1–6)", self.menu)
        sync_action.setCheckable(True)
        sync_action.setChecked(bool(self.config.get("sync_sessions", True)))
        sync_action.triggered.connect(self._toggle_sync)
        self.menu.addAction(sync_action)

        self.menu.addSeparator()
        reload_action = self.menu.addAction("Ablak újratöltése")
        reload_action.triggered.connect(self._reload_windows)
        restart_action = self.menu.addAction("Harness újraindítása")
        restart_action.triggered.connect(self.supervisor.restart)
        logs_action = self.menu.addAction("Naplók megnyitása")
        logs_action.triggered.connect(self._open_logs)
        self.menu.addSeparator()
        quit_action = self.menu.addAction("Kilépés")
        quit_action.triggered.connect(self.quit)

    def _sync_menu(self) -> None:
        # Az akciók check-state-jét a menü megnyitásakor frissítjük.
        self._build_menu()

    def _tray_activated(self, reason) -> None:  # noqa: ANN001
        if reason in (QSystemTrayIcon.ActivationReason.DoubleClick, QSystemTrayIcon.ActivationReason.Trigger):
            self.show_active()

    def _reload_windows(self) -> None:
        for window in self.windows.values():
            window.reload_token()

    def _open_logs(self) -> None:
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(STATE_DIR)))

    # -- motor --------------------------------------------------------------
    def _on_url(self, url: str) -> None:
        self.token_url = url
        log(f"token URL beállítva (port={self._port_of(url)})")
        # A tokenes URL egyszeri belépő: csak az első panel tölti be, a többi
        # a közös profilban beállított süti után a plain URL-t kapja. Így a
        # második asztal paneljei is bejelentkezve indulnak.
        plain = url.split("?", 1)[0]
        first = self.windows[1].views[0]
        for window in self.windows.values():
            window.token_url = url
            for view in window.views:
                if view is first:
                    view.setUrl(QUrl(url))
                else:
                    QTimer.singleShot(3500, lambda v=view: v.setUrl(QUrl(plain)))
        # Login után is jelenjen meg a 2×3 ablak (a Bezárás csak elrejti); a
        # tálcán a "Kilépés" állítja le a motort.
        self.apply_desktop(self.config.get("desktop", 1), show=True)
        # A legutóbb kiválasztott sessiont minden panelben nyissuk meg.
        QTimer.singleShot(5000, self._restore_selection)

    def _restore_selection(self) -> None:
        key = str(self.config.get("last_session") or "")
        if not key.startswith("session:"):
            return
        group = str(self.config.get("last_group") or "")
        title = str(self.config.get("last_title") or "")
        views = [view for view in self._all_views() if view.isVisible()]
        self._sync_guard_until = time.monotonic() + 6.0
        for view in views:
            self._open_session_in(view, key, group, title)
        log(f"session-restore: {key} ({len(views)} panel)")

    @staticmethod
    def _port_of(url: str) -> str:
        try:
            return url.split(":", 2)[2].split("/", 1)[0]
        except (IndexError, ValueError):
            return "?"

    def _on_failed(self, message: str) -> None:
        log(f"HIBA: {message}")
        if self.tray is not None:
            self.tray.showMessage(APP_NAME, message, QSystemTrayIcon.MessageIcon.Critical, 8000)

    def _watch_restart_request(self) -> None:
        """A UI „Harness újraindítása” gombja (restart-node.js) ezt a fájlt írja."""
        try:
            stamp = RESTART_REQUEST.stat().st_mtime
        except OSError:
            return
        if stamp <= self._restart_seen:
            return
        self._restart_seen = stamp
        try:
            os.replace(RESTART_REQUEST, STATE_DIR / f"restart-request.done-{int(time.time())}")
        except OSError:
            pass
        log("restart-request érkezett a UI-ból")
        self.supervisor.restart()

    # -- egy példány + IPC --------------------------------------------------
    def _start_ipc(self) -> None:
        name = f"dsh-shell-{os.getuid()}"
        QLocalServer.removeServer(name)
        self.server = QLocalServer(self)
        self.server.newConnection.connect(self._ipc_connection)
        if not self.server.listen(name):
            log(f"az IPC szerver nem indult el: {name}")

    def _ipc_connection(self) -> None:
        if self.server is None:
            return
        socket_ = self.server.nextPendingConnection()
        if socket_ is None:
            return
        socket_.readyRead.connect(lambda: self._ipc_read(socket_))
        socket_.disconnected.connect(socket_.deleteLater)

    def _ipc_read(self, socket_: QLocalSocket) -> None:
        command = bytes(socket_.readAll()).decode("utf-8", "replace").strip()
        log(f"IPC parancs: {command!r}")
        if command in ("show", "open"):
            self.show_active()
        elif command == "quit":
            self.quit()
        socket_.write(b"ok")
        socket_.flush()
        socket_.disconnectFromServer()

    def _notify_existing(self) -> None:
        name = f"dsh-shell-{os.getuid()}"
        probe = QLocalSocket()
        probe.connectToServer(name)
        if probe.waitForConnected(800):
            probe.write(b"show")
            probe.flush()
            probe.waitForBytesWritten(800)
            probe.disconnectFromServer()
        else:
            log("már fut egy shell, de az IPC nem érhető el")

    # -- életjel / kilépés --------------------------------------------------
    def _heartbeat(self) -> None:
        try:
            write_secret(TRAY_PID, str(os.getpid()))
            TRAY_HEARTBEAT.touch()
        except OSError:
            pass

    def quit(self) -> None:
        log("kilépés")
        try:
            self.supervisor.stop()
        finally:
            if self.tray is not None:
                self.tray.hide()
            if self.robot_window is not None:
                self.robot_window.force_close = True
                self.robot_window.close()
            for window in self.windows.values():
                window.force_close = True
                window.close()
            self.app.quit()

    # -- offscreen füstteszt -------------------------------------------------
    def _smoke_dismiss(self) -> None:
        """Csak a füstteszthez: a Preview Notice eltüntetése és nagyobb ablak."""
        for window in self.windows.values():
            window.showNormal()
            window.resize(6000, 1000)
            window.show()
            for view in window.views:
                view.page().runJavaScript(
                    "(() => { const b = [...document.querySelectorAll('button')]"
                    ".find((x) => /^(Continue|Folytatás)$/i.test((x.textContent || '').trim()));"
                    " if (b) b.click(); })();"
                )
        # Füstteszt: ha nincs session, nyissunk egyet az első workspace pluszával,
        # majd válasszuk ki az első session-sort — így a szinkron mérhető.
        first = self.windows[1].views[0]
        try:
            first.page().runJavaScript(
                "(() => {"
                " const row = document.querySelector('[data-row-key^=\"session:\"]');"
                " if (row) { row.click(); return row.getAttribute('data-row-key'); }"
                " const plus = [...document.querySelectorAll('button')].find((b) => {"
                "   const a = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');"
                "   return /munkamenet|session|beszélgetés/i.test(a) && b.closest('[data-row-key^=\"workspace:\"]');"
                " });"
                " if (plus) { plus.click(); return 'plus'; }"
                " return 'no-row';"
                "})()",
                lambda result: log(f"smoke: first session click={result}"),
            )
        except RuntimeError:
            pass
        QTimer.singleShot(1600, self._smoke_select_first_session)

    def _smoke_select_first_session(self) -> None:
        first = self.windows[1].views[0]
        try:
            first.page().runJavaScript(
                "(() => { const row = document.querySelector('[data-row-key^=\"session:\"]');"
                " if (!row) return 'no-row'; row.click();"
                " return JSON.stringify({ key: row.getAttribute('data-row-key'),"
                " aria: row.getAttribute('aria-selected'), cls: row.className }); })()",
                lambda result: log(f"smoke: second session click={result}"),
            )
        except RuntimeError:
            pass
        QTimer.singleShot(4500, self._smoke_capture)

    def _smoke_capture(self) -> None:
        ok = False
        try:
            for desktop, window in self.windows.items():
                for index, view in enumerate(window.views):
                    title = view.title()
                    path = STATE_DIR / f"smoke-d{desktop}-p{index + 1}.png"
                    if window.isVisible() and view.isVisible():
                        saved = view.grab().save(str(path))
                        log(f"smoke: desktop {desktop} pane {index + 1} title={title!r} shot={saved}")
                    if "DeepSeek" in title:
                        ok = True
        except Exception as error:  # noqa: BLE001
            log(f"smoke hiba: {error}")
        print("SMOKE_OK" if ok else "SMOKE_NO_TITLE")
        self.quit()


# ── belépés ────────────────────────────────────────────────────────────────
def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="DeepSeek Harness Linux shell (2×3 panes + tray)")
    parser.add_argument("--url", default="", help="külső token URL (nem indít motort)")
    parser.add_argument("--no-supervise", action="store_true", help="ne indítsa a motort")
    parser.add_argument("--profile", default="", help="DSH profil (alap: dsh)")
    parser.add_argument("--port", type=int, default=0, help="harness port (alap: 3080)")
    parser.add_argument("--dsh-home", default="", help="DSH_HOME a felügyelt motorhoz")
    parser.add_argument("--panes", type=int, default=0, help="összes panel (1–6, alap: 6)")
    parser.add_argument("--autostart", action="store_true", help="login utáni indítás (tálca, ablak a token után)")
    parser.add_argument("--smoke", type=int, default=0, help="offscreen füstteszt N másodperc után")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    _ensure_dirs()
    if os.environ.get("QT_QPA_PLATFORM") == "offscreen":
        os.environ.setdefault("QTWEBENGINE_CHROMIUM_FLAGS", "--disable-gpu --no-sandbox")
    QGuiApplication.setDesktopFileName(APP_ID)
    app = QApplication(sys.argv[:1])
    app.setApplicationName(APP_NAME)
    app.setApplicationDisplayName(APP_NAME)
    app.setDesktopFileName(APP_ID)
    shell = Shell(app, args)
    if not shell.lock_ok:
        return 0
    return int(app.exec())


if __name__ == "__main__":
    raise SystemExit(main())

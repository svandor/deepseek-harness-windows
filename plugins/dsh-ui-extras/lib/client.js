/**
 * Browser half of the DSH UI extras plugin: the extended statistics row.
 *
 * Hand-written bundle in the same shape the built client plugins use. The
 * factory only registers; every side effect happens when the shell materializes
 * the module.
 *
 * Contracts learned the hard way (see docs/safe-plugin-development.md):
 *   * client services are requested by their SHORT names (`slots`, `locale`);
 *   * a session-scoped slot view receives its data hooks from the shell, so
 *     `props.useProjection("tokenUsage")` / `("sessionStats")` is the supported
 *     read path;
 *   * `conversation.composer.dock` is the ambient row below the composer card —
 *     the same place the built-in "N turns ... Cache hit" pills live. The
 *     built-in pills are hidden and replaced by this extended row so there is
 *     ONE statistics line, not two;
 *   * the balance comes from the host half (`GET /ui-extras/balance`), which
 *     owns the API key; the browser never sees it.
 *
 * It also owns the approval prompt: the built-in card offers one-shot answers
 * only, so this plugin takes over the composer for approval interactions and
 * adds the "remember this approval type" buttons. The type is derived and stored
 * on the host (`/ui-extras/approvals`), which then answers that type itself — see
 * the remembered-approvals section of the host half.
 *
 * Four remember scopes are offered, narrowing left to right:
 *
 *   * `session`   — this conversation only (host memory, gone on restart),
 *   * `path-dir`  — only inside the folder the pending call names,
 *   * `path-file` — only the exact file the pending call names,
 *   * `tool` / `all` — the durable per-tool / every-tool type grants.
 *
 * The location scopes are only offered when the pending tool call actually names
 * a path (`file_path` / `path`), because the approval request itself carries no
 * location: the host re-derives it from the session log's `tool/call` event.
 *
 * Every visible string lives in the `hu` / `en` dictionaries below and is
 * requested through the slot-provided `t` function, so the row follows the
 * interface language instead of mixing languages.
 */

/**
 * The address-bar query as it was when this bundle was EVALUATED.
 *
 * The shell strips the sign-in token from the address bar during boot, so a
 * later read of `location.search` inside `apply()` already sees a clean URL.
 * That is why the language-pack probe (`?dsh-ui-extras-probe=1`) never sent its
 * report and why the debug handle stayed unpublished. Captured here, at script
 * evaluation — before any of the shell's own code runs — both flags survive.
 */
var __dshUiExtrasSearchAtLoad = (function () {
  try {
    return String(window.location.search);
  } catch (error) {
    return "";
  }
})();

window.__ModuleLoader__.load({
  id: "dsh-ui-extras",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var react = require("react");
    var jsx = require("react/jsx-runtime");

    /**
     * A rétegzett (portal) tooltiphez. A natív `title` tooltipet a Chromium
     * kemény magasságkorlátja (~520px) levágja, ezért a statisztikai lábléc
     * hosszú tartalma saját, HTML-ben rajzolt tooltipbe kerül.
     */
    var reactDom = null;
    try {
      reactDom = require("react-dom");
    } catch (error) {
      reactDom = null;
    }

    /**
     * The shell's shared UI primitives, when this module graph exposes them.
     *
     * The approval card uses the primitive's Button so it looks exactly like the
     * built-in prompt it replaces. The require is optional on purpose: a
     * composition without the primitives must still be able to approve, which is
     * why every use site falls back to the plugin's own button class.
     */
    var primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    } catch (error) {
      primitives = null;
    }
    // A loader that answers an unresolvable request with `undefined` (instead of
    // throwing) must not turn into a property access on nothing later.
    if (!primitives || typeof primitives.Button !== "function") primitives = null;

    /** Locale namespace owned by this plugin. */
    var NS = "ui-extras";

    /**
     * Build marker, reported with the boot diagnostics.
     *
     * Without it there is no way to tell whether a page is running the bundle on
     * disk or an older one the browser kept: the plugin URL carries a revision
     * query, and a stale page looks exactly like a failing one.
     */
    var BUILD = "2026-10-23.1";

    /**
     * One-time cleanup of this plugin's leftovers in the browser.
     *
     * Automatic re-opening wrote the right sidebar's dock layout into browser
     * storage, and that stored column could come back covering the interface. A
     * browser preference is not worth a broken layout, so the keys this plugin
     * wrote — and any dock/column layout key — are dropped once, guarded by a
     * version stamp. The settings the user actually chose (theme, language) live
     * on the host, so nothing of theirs is lost.
     */
    function cleanupPanelStorage() {
      try {
        var marker = "dsh-ui-extras.cleanup";
        if (window.localStorage.getItem(marker) === "2026-09-27.2") return;
        window.localStorage.setItem(marker, "2026-09-27.2");

        var doomed = [];
        for (var i = 0; i < window.localStorage.length; i++) {
          var key = window.localStorage.key(i);
          if (key === null || key === marker) continue;
          // Only OUR keys. The framework's sidebar/dock layout is its own state
          // and must not be wiped: the restore above lives beside it.
          if (key.indexOf("dsh-ui-extras.") === 0) doomed.push(key);
        }
        doomed.forEach(function (key) {
          try { window.localStorage.removeItem(key); } catch (error) { }
        });
        reportToHost("storage cleanup", "removed " + String(doomed.length) + " key(s): " + doomed.slice(0, 12).join(", "));
      } catch (error) { }
    }

    /**
     * One width restore per page, and a guard for this plugin's own drag.
     *
     * The synthetic drag ends with a `pointerup`, and the width watcher treats a
     * pointerup on the handle as "the user resized it" — without the guard the
     * restore saved whatever width it saw mid-drag (the log showed `remembered 860`
     * racing a wanted 482), which is why the width only sometimes came back.
     */
    var widthRestoreState = { started: false };
    var syntheticDrag = false;

    /**
     * Recovery helpers published by the mounted corner controls and consumed by
     * the connection watchdog. The watchdog is not part of the component tree,
     * so it cannot close over the component's functions; the component fills
     * this in on every render instead.
     */
    var serverRecovery = null;

    /**
     * The host's own working directory, asked for once at boot.
     *
     * The last resort for panels that have neither a session nor a workspace
     * selected (a freshly opened window before any conversation exists). The
     * harness runs in the workspace directory, so its answer is the right default.
     */
    var hostWorkspace = null;

    function loadHostWorkspace() {
      return fetch("/ui-extras/workspace", { headers: { Accept: "application/json" } })
        .then(function (response) { return response.json(); })
        .then(function (body) {
          if (body && body.ok === true && typeof body.workspace === "string" && body.workspace !== "") {
            hostWorkspace = body.workspace;
          }
          return hostWorkspace;
        })
        .catch(function () { return null; });
    }

    /**
     * The host's working directory as a FUNCTION, so a panel that renders later
     * reads the answer that arrived in the meantime.
     *
     * `hostWorkspace` is filled asynchronously, and a slot's `inject` callback
     * captures whatever it returned at registration time — which was null on a
     * fresh page. Passing this getter instead keeps that fallback alive; the
     * panel calls it on every render.
     */
    function hostWorkspaceOf() {
      return hostWorkspace;
    }

    /**
     * The workspace path recorded on the CURRENT selection of a sessions
     * snapshot, or null.
     *
     * `current` is the documented field (`SessionListState.current`); the older
     * `selected`/`selectedId` spellings are read as well so a snapshot from a
     * different controller revision still answers. The row's `cwd` is the
     * directory that Session was opened in, which is exactly the directory a
     * terminal of that Session has to run in.
     */
    function pickSessionWorkspace(sessions) {
      try {
        if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return null;
        var snapshot = sessions.list.getSnapshot();
        if (!snapshot) return null;
        var id = snapshot.current;
        if (id === undefined || id === null) {
          var selected = snapshot.selected;
          id = typeof selected === "string" ? selected : (selected && selected.id);
        }
        if (id === undefined || id === null) id = snapshot.selectedId;
        if (id === undefined || id === null) return null;
        var entry = snapshot.byId ? snapshot.byId[id] : undefined;
        if (entry && typeof entry.cwd === "string" && entry.cwd !== "") return entry.cwd;
      } catch (error) { }
      return null;
    }

    /**
     * Report a client-side failure to the host, which appends it to
     * state\ui-extras-client.log. The host cannot see the browser, so without
     * this a broken panel looks like "the deploy froze" and there is nothing to
     * inspect. Failures here are swallowed: reporting must never add a failure.
     */
    function reportToHost(kind, detail) {
      try {
        var text = kind + ": " + detail;
        console.error("[dsh-ui-extras] " + text);
        if (typeof fetch === "function") {
          fetch("/ui-extras/log", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: text + "\n@" + String(location.href)
          }).catch(function () { });
        }
      } catch (error) { }
    }

    /**
     * Run one initialisation step in isolation. A throw inside a boot effect can
     * take the whole plugin — and with it the statistics row and every panel —
     * down, so each step reports and continues instead.
     */
    function safeRun(label, body) {
      try {
        return body();
      } catch (error) {
        reportToHost("init failed", label + " :: " + String(error && error.stack ? error.stack : error));
        return null;
      }
    }

    /**
     * Namespaces whose built-in English copy is replaced by a Hungarian
     * dictionary. The locale runtime refuses a second owner for an existing
     * (namespace, language) pair, so the shipped English cannot be overwritten;
     * `hu` is a NEW language, and the runtime's lookup chain is
     * `hu -> en -> common -> key`. That means every key left out of a Hungarian
     * dictionary falls back to correct English instead of showing a raw key, so
     * these dictionaries can grow a namespace at a time.
     */
    var PACK_NS = "common";

    /**
     * Hungarian copy for the `common` namespace — the cross-feature vocabulary
     * that every button, row action and truncation notice reads through when a
     * feature's own namespace has no key. This is what turns the separator
     * dialogs, the "Load earlier" control and the sidebar's copy actions into
     * Hungarian in one step.
     */
    var commonHu = {
      "ok": "Rendben",
      "cancel": "Mégse",
      "close": "Bezárás",
      "copy": "Másolás",
      "copied": "Kimásolva",
      "copy.failed": "A másolás nem sikerült",
      "copy.value": "Érték másolása",
      "copy.json": "JSON másolása",
      "copy.path": "Tulajdonság-útvonal másolása",
      "copy.prettyJson": "Formázott JSON másolása",
      "copy.compactJson": "Tömör JSON másolása",
      "copy.optionsHint": "{action}; jobb kattintással másolási mód választható",
      "retry": "Újra",
      "loading": "Betöltés…",
      "load.failed": "A betöltés nem sikerült",
      "submit": "Küldés",
      "submitting": "Küldés…",
      "next": "Tovább",
      "previous": "Vissza",
      "skip": "Kihagyás",
      "delete": "Törlés",
      "edit": "Szerkesztés",
      "save": "Mentés",
      "search": "Keresés",
      "more": "Több",
      "collapse": "Összecsukás",
      "expand": "Kibontás",
      "back": "Vissza",
      "brand.localBuild": "DSH helyi build",
      "unknown": "ismeretlen",
      "none": "nincs",
      "truncated": "levágva",
      "json.collapseNode": "JSON csomópont összecsukása",
      "json.expandNode": "JSON csomópont kibontása",
      "json.label": "JSON",
      "markdown.footnotes": "lábjegyzetek",
      "markdown.truncatedCharacters": "… levágva, összesen {total} karakter",
      "number.thousand": "{value} e",
      "number.million": "{value} M"
    };

    /**
     * Hungarian copy for the built-in feature namespaces.
     *
     * Keyed by namespace, registered one namespace at a time through
     * ctx.locale.register(ns, "hu", …) so a missing key falls back to the
     * correct built-in English. Only namespaces that are actually worth reading
     * in Hungarian are listed; an English-looking string in the interface means
     * its key is not covered here yet, never a broken build. tools/check-plugin.mjs
     * verifies every key below against the shipped English dictionaries, so a
     * typo cannot silently fall back.
     */
    var packHu = {
      /** Sidebar session list. */
      "sidebar": {
        "session.new": "Új beszélgetés",
        "session.new.label": "Új beszélgetés",
        "toggle.open": "Oldalsáv megnyitása",
        "toggle.collapse": "Oldalsáv összecsukása",
        "panels.label": "Globális panelek"
      },
      /** Workspace and session list, search, rename, delete. */
      "workspace": {
        "group.ungrouped": "Csoportosítatlan",
        "session.new": "Új beszélgetés",
        "section.workspaces": "Munkaterületek",
        "section.sessions": "Beszélgetések",
        "viewOptions.label": "Nézet beállításai",
        "groupBy.label": "Csoportosítás",
        "groupBy.workspace": "Munkaterület szerint",
        "groupBy.flat": "Egy listában",
        "orderBy.label": "Rendezés",
        "orderBy.manual": "Kézi",
        "orderBy.updated": "Utolsó frissítés",
        "sessions.expand": "További {n} beszélgetés",
        "sessions.collapse": "Kevesebb",
        "empty.none": "Még nincs beszélgetés",
        "empty.noMatches": "Nincs találat",
        "workspace.add": "Munkaterület hozzáadása",
        "search.sessions.aria": "Keresés a beszélgetésekben",
        "search.placeholder": "Keresés a beszélgetésekben…",
        "search.clear": "Keresés törlése",
        "search.results.aria": "Keresési találatok",
        "search.pending": "Keresés a beszélgetések előzményeiben…",
        "search.unavailable": "A tartalomkeresés átmenetileg nem elérhető. Név szerinti találatok láthatók.",
        "search.noMatches": "Nincs egyező beszélgetés",
        "search.hasMore": "Az első {n} találat látható. Szűkítsd a keresést.",
        "menu.addWorkspace": "Munkaterület hozzáadása…",
        "picker.loading": "Munkaterületek betöltése…",
        "conflict.named": "Már létezik „{name}” nevű munkaterület.",
        "folderError.title": "A mappa nem nyitható meg",
        "folderError.retry": "Új választás",
        "rename": "Átnevezés",
        "rename.workspace.title": "Munkaterület átnevezése",
        "rename.session.title": "Beszélgetés átnevezése",
        "field.workspaceName": "Munkaterület neve",
        "field.sessionName": "Beszélgetés neve",
        "delete.workspace": "Munkaterület törlése",
        "delete.desc": "Eltávolítja a(z) „{name}” elemet a munkaterület-listából. A mappa és a beszélgetésnaplók megmaradnak. A beszélgetései a Csoportosítatlan alatt jelennek meg.",
        "delete.pending": "Munkaterület törlése…",
        "menu.fork": "Beszélgetés elágaztatása",
        "menu.archiveSession": "Beszélgetés archiválása",
        "sessions.count.one": "{n} beszélgetés",
        "sessions.count.other": "{n} beszélgetés",
        "actions.workspace.aria": "Munkaterület műveletek: {name}",
        "actions.session.aria": "Beszélgetés műveletei: {name}",
        "actions.newSession.aria": "Új beszélgetés itt: {name}",
        "status.running": "Fut",
        "status.subagentsRunning.one": "{n} alügynök fut",
        "status.subagentsRunning.other": "{n} alügynök fut",
        "status.idle": "Tétlen",
        "status.waitingApproval": "Jóváhagyásra vár",
        "status.planReview": "Terv felülvizsgálatra vár",
        "status.waitingAnswer": "Válaszra vár",
        "status.completed": "Kész",
        "schedule.active": "Van aktív ütemezett feladat",
        "hover.created": "Létrehozva: {time}",
        "hover.copied": "Kimásolva",
        "date.ymd": "{y}-{m}-{d}",
        "time.now": "most",
        "time.minutes": "{n} perc",
        "time.hours": "{n} óra",
        "time.days": "{n} nap",
        "time.months": "{n} hónap",
        "time.years": "{n} év",
        "time.ago": "{t} ezelőtt"
      },
      /** Settings dialog shell and connection state. */
      "settings": {
        "trigger": "Beállítások",
        "title": "Beállítások",
        "close": "Bezárás",
        "openDocument": "Konfigurációs fájl megnyitása",
        "openDocument.error": "A konfigurációs fájlt nem sikerült megnyitni",
        "general.nav": "Általános",
        "connection.error": "Megszakadt",
        "connection.retry": "Újracsatlakozás most",
        "connection.connecting": "Újracsatlakozás",
        "connection.connected": "Kapcsolódva",
        "connection.reconnect": "Megszakadt, újracsatlakozás most",
        "connection.restart": "Automatikus újracsatlakozás, kapcsolódás most"
      },
      /** Model and reasoning-effort picker. */
      "model": {
        "command.description": "A beszélgetés modelljének kiválasztása",
        "option.loadError": "A modellkatalógus betöltése nem sikerült: {message}",
        "option.deepseekV4Flash.description": "Gyors, hatékony és gazdaságos; fókuszált, rutin- vagy párhuzamos feladatokhoz.",
        "option.deepseekV4Pro.description": "Erősebb ügynökös kódolás, tudás és nehéz következtetés; összetett vagy minőségkritikus feladatokhoz, magasabb költséggel.",
        "trigger.fallback": "Modell választása",
        "trigger.loading": "Modellek betöltése…",
        "trigger.selectAria": "Modell választása",
        "trigger.aria": "Modell választása, jelenlegi: {model}",
        "trigger.ariaEffort": "Modell választása, jelenlegi: {model}, következtetési szint: {effort}",
        "menu.aria": "Modell és következtetési szint",
        "menu.model": "Modell",
        "menu.effort": "Szint",
        "effort.providerDefault": "Alapértelmezett",
        "status.loading": "Modellista frissítése…",
        "error.action": "A modellművelet nem sikerült: {message}",
        "action.reload": "Újratöltés",
        "warning.groupLoad": "{name} betöltése nem sikerült: {message}",
        "empty.models": "Nincs elérhető modell.",
        "blocked.composer": "Ez a modell nem elérhető — válassz egyet a folytatáshoz",
        "empty.efforts": "Ez a modell nem kínál következtetési szinteket."
      },
      /** Slash-command picker and plan/skill panels. */
      "command": {
        "description.compact": "A régebbi beszélgetés-előzmény tömörítése",
        "description.export": "A beszélgetés naplójának letöltése ZIP archívumként",
        "description.feedback": "visszajelzés rögzítése erről a beszélgetésről",
        "description.goal": "hosszú futású feladat céljának beállítása vagy megtekintése",
        "description.permission": "Jogosultsági szint váltása (sandbox mód + jóváhagyási szabály)",
        "description.plan": "Terv mód be- vagy kikapcsolása",
        "search.placeholder": "Keresés…",
        "search.aria": "Opciók szűrése",
        "status.loading": "Opciók betöltése…",
        "status.applying": "Alkalmazás…",
        "status.empty": "Nincs opció",
        "overlay.aria": "/{command} opciók",
        "listbox.aria": "/{command} találatok",
        "notice.attachmentsUnsupported": "/{command} nem fogad mellékletet; előbb távolítsd el őket"
      },
      /** Plan-mode chip. */
      "plan": {
        "chip.label": "Terv",
        "chip.on.aria": "Terv mód bekapcsolva, nyomd meg a kikapcsoláshoz",
        "chip.on.title": "Terv mód bekapcsolva — kattints a kikapcsoláshoz (/plan off)",
        "chip.off.aria": "Terv mód kikapcsolva, nyomd meg a bekapcsoláshoz",
        "chip.off.title": "Terv mód kikapcsolva — kattints a bekapcsoláshoz (/plan)",
        "chip.exitFailed": "A terv módból nem sikerült kilépni"
      },
      /** Long-running goal card. */
      "goal": {
        "phase.active": "Aktív cél",
        "phase.active.disarmed": "Inaktív cél",
        "phase.paused": "Szüneteltetett cél",
        "phase.blocked": "Elakadt cél",
        "objective.aria": "A cél megfogalmazása",
        "commandInput.aria": "Parancsbevitel",
        "action.save": "Cél mentése",
        "action.cancel": "Szerkesztés elvetése",
        "action.pause": "Cél szüneteltetése",
        "action.resume": "Cél folytatása",
        "action.edit": "Cél szerkesztése",
        "action.clear": "Cél törlése"
      },
      /** Skill load row. */
      "skill": {
        "row.title": "Készség",
        "row.running": "Készség betöltése",
        "row.failed": "A készség betöltése nem sikerült",
        "row.stopped": "A készség betöltése leállt",
        "row.instructions": "Utasítások",
        "row.inspect": "Megtekintés",
        "menu.userOnly": "csak felhasználói"
      },
      /** Clarifying questions and plan review. */
      "question": {
        "error.incomplete": "Előbb fejezd be ezt a kérdést.",
        "error.unanswered": "Válassz egy lehetőséget, vagy írj be saját választ.",
        "nav.prev": "Előző kérdés",
        "nav.next": "Következő kérdés",
        "nav.minimize": "Kérdéskártya összecsukása",
        "nav.maximize": "Kérdéskártya kibontása",
        "nav.cancel": "Az összes kérdés elvetése",
        "option.recommended": "Javasolt",
        "custom.placeholder": "Írd be a válaszod",
        "action.skip": "Kérdés kihagyása",
        "action.next": "Tovább",
        "plan.header": "Terv felülvizsgálata",
        "plan.approve": "Jóváhagyás",
        "plan.decline": "Elutasítás",
        "plan.discuss": "Beszéljünk róla"
      },
      /** Approval prompt (the composer takeover the plugin itself also renders). */
      "approval": {
        "waiting": "Jóváhagyásra vár",
        "detail.aria": "Jóváhagyás részletei",
        "escalation": "A(z) {toolName} eszköz emelt szintű futtatást kér",
        "reject": "Elutasítás",
        "allowOnce": "Engedélyezés egyszer"
      },
      /** @-reference picker. */
      "reference": {
        "section.files": "Fájlok és mappák",
        "section.sessions": "Beszélgetések",
        "candidate.noCwd": "(nincs munkakönyvtár)",
        "crumb.root": "Munkaterület",
        "time.now": "most",
        "time.minutes": "{n} perc",
        "time.hours": "{n} óra",
        "time.days": "{n} nap",
        "time.months": "{n} hónap",
        "time.years": "{n} év"
      },
      /** "Open in app" menu. */
      "open-in-app": {
        "open.title": "Munkaterület megnyitása ezzel: {app}",
        "open.tooltip": "Megnyitás helyben",
        "open.error": "A megnyitás nem sikerült",
        "menu.toggle": "Válassz alkalmazást a megnyitáshoz",
        "menu.aria": "Megnyitás ezzel",
        "app.finder": "Finder",
        "app.explorer": "Fájlkezelő",
        "app.filemanager": "Fájlok",
        "app.terminal": "Terminál"
      },
      /** Workspace file browser in the sidebar. */
      "sidebarFiles": {
        "type.label": "Fájlok",
        "guide.title": "Munkaterület fájljai",
        "guide.description": "A beszélgetés munkaterületének fájljai",
        "entry.other": "Nem fájl és nem mappa, ezért nem nyitható meg.",
        "error.notFound": "Ez a mappa eltűnt. Lehet, hogy áthelyezték vagy törölték.",
        "error.outsideWorkspace": "Ez a mappa a munkaterületen kívül van, ezért az oldalsáv nem olvassa.",
        "error.notDirectory": "Ez nem mappa.",
        "error.unavailable": "Az olvasás nem sikerült: {message}"
      },
      /** Message feedback dialog. */
      "feedback": {
        "action.like": "Jó válasz",
        "action.likeActive": "Értékelés törlése",
        "action.dislike": "Hibás válasz",
        "action.dislikeActive": "Értékelés törlése",
        "dialog.title": "Visszajelzés küldése",
        "dialog.categories": "Visszajelzés kategóriája",
        "dialog.detail": "Visszajelzés részletei",
        "dialog.hint": "Egészítsd ki részletekkel, hogy javíthassunk. A beküldéssel a jelenlegi beszélgetés naplója is elküldésre kerül.",
        "category.task-result": "Feladat eredménye",
        "category.instruction-following": "Utasítás megértése és követése",
        "category.product-interaction": "Termékfunkciók és használat",
        "category.service-stability": "Stabilitás és sebesség",
        "category.resource-cost": "Erőforrás-használat és költség",
        "category.security-privacy-permission": "Biztonság, adatvédelem és jogosultságok",
        "category.other": "Egyéb",
        "toast.recorded": "Köszönjük a visszajelzést",
        "error.conflict": "Ez a visszajelzés máshol módosult; a legfrissebb állapot látható",
        "error.load": "A visszajelzést nem sikerült betölteni",
        "error.generic": "A visszajelzést nem sikerült menteni",
        "error.noteTooLarge": "A leírás túl hosszú; rövidítsd, és küldd be újra"
      },
      /** Conversation view: history, turn navigation, transcript settings. */
      "chat": {
        "view.chat": "Beszélgetés",
        "number.groupSeparator": " ",
        "duration.compactSeconds": "{seconds} mp",
        "duration.compactMinutes": "{minutes} p {seconds} mp",
        "duration.milliseconds": "{milliseconds} ms",
        "stats.counts": "{turns} kör {steps} lépés",
        "stats.cacheHit": "Gyorsítótár-találat {percent}%",
        "stats.dialog.title": "Beszélgetés statisztikái",
        "stats.dialog.usageTitle": "Zseton használat",
        "stats.dialog.llmTime": "LLM idő",
        "stats.dialog.toolTime": "Eszközidő",
        "stats.dialog.ttft": "Átlagos idő az első zsetonig (TTFT)",
        "stats.dialog.speed": "Zseton másodpercenként (TPS)",
        "chat.loadingHistory": "Előzmények betöltése…",
        "chat.loadError": "Az előzmények betöltése nem sikerült: {message} ({code})",
        "chat.loadOlder": "Korábbiak betöltése",
        "chat.toBottom": "Vissza az aljára",
        "chat.deepDiving": "Mélyebb elemzés…",
        "chat.turnNavigation.label": "Körök közötti ugrás",
        "chat.turnNavigation.jump": "Ugrás a(z) {turn}. körre",
        "chat.turnNavigation.jumpLoad": "A(z) {turn}. kör betöltése és megnyitása",
        "chat.turnNavigation.turn": "{turn}. kör",
        "settings.transcript.title": "Beszélgetés megjelenítése",
        "settings.transcript.description": "A lezárt körök folyamat-tartalmát szabályozza",
        "settings.transcript.normal": "Normál",
        "settings.transcript.compact": "Tömör",
        "fileOpen.title": "A fájlt nem sikerült megnyitni",
        "fileOpen.unknown": "Ezt a fájlt nem sikerült megnyitni",
        "message.extraBlock": "További tartalomblokk",
        "message.systemPrompt": "Rendszerprompt",
        "message.systemPromptUpdate": "Rendszerprompt frissítése",
        "message.contextInjection": "Kontextus befecskendezése",
        "message.contextRecall": "Beszélgetés felidézése",
        "message.referenceSummary": "Hivatkozott beszélgetés · {labels}",
        "message.referenceSeparator": ", ",
        "message.context.instructions.loaded": "betöltve",
        "message.context.instructions.added": "hozzáadva",
        "message.context.instructions.updated": "frissítve",
        "message.context.instructions.removed": "eltávolítva",
        "message.context.catalog.replaced": "Lecserélt katalógus",
        "message.context.catalog.more": "… további {count}",
        "message.context.snapshot.supersedes": "A korábbi pillanatképek helyett",
        "message.context.relay.from": "A következő beszélgetésből: {session}",
        "message.context.recall.counts": "{retained} megtartva · {omitted} kihagyva",
        "message.context.recall.truncated": "levágva",
        "message.compaction": "Kontextus tömörítve",
        "message.compaction.running": "Kontextus tömörítése…",
        "message.compaction.completed": "{items} előzményelem tömörítve (~{tokens} zseton)",
        "message.compaction.expand": "Tömörítési összefoglaló megtekintése",
        "message.compaction.unavailable": "A tömörítési összefoglaló nem elérhető",
        "message.compaction.commandTitle": "compact",
        "message.think": "Gondolkodás",
        "message.unknownSurface": "Ismeretlen felületi esemény: {type}",
        "message.unknownBlock": "Ismeretlen tartalomblokk",
        "message.turnProcess.toolCalls.one": "{count} eszközhívás",
        "message.turnProcess.toolCalls.other": "{count} eszközhívás",
        "message.turnProcess.messages.one": "{count} üzenet",
        "message.turnProcess.messages.other": "{count} üzenet",
        "message.turnProcess.subagents.one": "{count} alügynök",
        "message.turnProcess.subagents.other": "{count} alügynök",
        "message.turnProcess.thoughtForAWhile": "Egy ideig gondolkodott",
        "message.turnProcess.separator": "  ·  ",
        "message.stopped": "Leállítva",
        "message.branch": "Elágazás új beszélgetésbe",
        "message.branchUnavailable": "Csak egy lezárt kör utolsó üzeneténél érhető el",
        "message.retry.active": "Modellkérés újrapróbálása",
        "message.retry.cancelled": "A modellkérés újrapróbálása megszakítva",
        "message.retry.started": "A modellkérés újrapróbálva",
        "message.retry.scheduled": "Várakozás a modellkérés újrapróbálására",
        "message.retry.status": "{label} ({retry}/{maximum}) · {seconds} mp",
        "message.retry.delay": "Újrapróbálás késleltetése: ",
        "message.retry.failure": "Hiba oka: ",
        "message.failure.auth": "Az API-kulcs érvénytelen",
        "message.turnError": "Ez a kör nem sikerült",
        "message.maxTokens": "Elérted a kimeneti zseton korlátot",
        "message.maxTokens.hint": "A válasz levágódott; a korábbi kimenet megmaradt a beszélgetésben. Küldd el, hogy „folytasd”, és a modell folytatni tudja.",
        "message.ranFor": "{duration} ideig futott",
        "message.tokensPerSecond": "{tps} zseton/s",
        "message.turnUsage.title": "Kör használata",
        "message.turnUsage.consumed": "Használat: {total}",
        "message.turnUsage.model": "Szolgáltató / modell",
        "message.turnUsage.cacheHit": "Gyorsítótár-találat",
        "message.turnUsage.input": "Nem gyorsítótárazott bemenet",
        "message.turnUsage.cacheRead": "Gyorsítótárból olvasott bemenet",
        "message.turnUsage.cacheWrite": "Gyorsítótárba írt bemenet",
        "message.turnUsage.output": "Kimenet",
        "message.turnUsage.reasoning": " ({tokens} következtetés)",
        "message.turnUsage.count": "{count} zseton",
        "message.turnTime.title": "Kör ideje és sebessége",
        "message.turnTime.duration": "Teljes futásidő",
        "message.turnTime.speed": "Zseton másodpercenként (TPS)",
        "message.turnTime.ttft": "Idő az első zsetonig (TTFT)",
        "duration.seconds": "{seconds} mp",
        "duration.minutes": "{minutes} p {seconds} mp",
        "command.running": "Futás…",
        "command.failed": "A parancs nem sikerült",
        "command.done": "Kész",
        "command.title": "Parancs",
        "row.running": "Fut",
        "row.failed": "Hiba",
        "json.truncated": "… levágva, összesen {total} karakter",
        "clock.md": "{m}/{d}",
        "clock.ymd": "{y}-{m}-{d}"
      },
      /** Composer, attachments, tool rows, queue and terminal output. */
      "conversation": {
        "hint.goal": "add meg a hosszú futású feladat célját",
        "hint.goal.active": "a cél aktív — szerkesztés / szüneteltetés / folytatás / törlés",
        "placeholder.default": "Írj üzenetet vagy adj feladatot, / parancsok, @ fájlok vagy beszélgetések",
        "placeholder.unavailable": "A beszélgetés nem elérhető",
        "placeholder.parentOffline": "A szülő beszélgetés offline; a küldés nem elérhető, de a futást le tudod állítani",
        "placeholder.hero": "Írd le, mit szeretnél építeni, / parancsok, @ fájlok vagy beszélgetések",
        "placeholder.workspace": "Válassz munkaterületet a kezdéshez",
        "placeholder.steerQueue": "Cmd/Ctrl+Enter az összes várakozó üzenetet átirányítja",
        "input.commands": "Parancsok",
        "input.stop": "Generálás leállítása",
        "input.send": "Üzenet küldése",
        "input.send.queue": "Üzenet sorba állítása",
        "input.send.steer": "Üzenet átirányítása",
        "input.accessMode": "Hozzáférési mód, jelenleg: {name}",
        "attachment.pending": "Feltöltésre váró mellékletek",
        "attachment.scrollLeft": "Mellékletek görgetése balra",
        "attachment.scrollRight": "Mellékletek görgetése jobbra",
        "attachment.dropTitle": "Húzz ide fájlokat vagy képeket a hozzáadáshoz",
        "attachment.dropDesc": "Képek: legfeljebb {count} kép, egyenként {size}",
        "attachment.dropBlocked": "Fájl és kép most nem adható hozzá",
        "image.pending": "Feltöltésre váró képek",
        "image.openOriginal": "Eredeti megtekintése",
        "image.openOriginalLabel": "{label}, kattints az eredeti megtekintéséhez",
        "image.remove": "A(z) {name} kép eltávolítása",
        "image.original": "Eredeti kép",
        "image.label": "Kép",
        "image.loadFailed": "A kép betöltése nem sikerült; kattints az újrapróbáláshoz",
        "image.loading": "Kép betöltése…",
        "image.preview": "Eredeti kép előnézete",
        "image.closePreview": "Az eredeti kép előnézetének bezárása",
        "image.unsupportedType": "Csak PNG, JPG, WebP és GIF kép támogatott",
        "image.tooMany": "Egy üzenet legfeljebb {count} képet tartalmazhat",
        "image.fileTooLarge": "Minden kép kisebb legyen, mint {size}",
        "image.totalTooLarge": "A képek összesen meghaladják a(z) {size} méretet; távolíts el néhányat, és próbáld újra",
        "image.tooManyPixels": "A kép felbontása túl nagy; tömörítsd, és próbáld újra",
        "image.dimensionTooLarge": "A kép oldalai legfeljebb {size}px méretűek lehetnek; kicsinyítsd, és próbáld újra",
        "image.modelUnsupported": "A jelenlegi modell nem támogatja a képeket; válts olyan modellre, amely igen",
        "image.sendFailed": "A képek küldése nem sikerült ({reason}); vedd fel újra őket, és próbáld megint",
        "file.attach": "Melléklet hozzáadása",
        "file.pending": "Feltöltésre váró fájlok",
        "file.remove": "A(z) {name} fájl eltávolítása",
        "file.uploading": "Feltöltés…",
        "file.uploadFailed": "A feltöltés nem sikerült; kattints az újrapróbáláshoz",
        "file.retry": "A(z) {name} feltöltésének újrapróbálása",
        "file.stillUploading": "A fájlok feltöltése még tart; a befejezésük után küldd el",
        "file.sessionUnavailable": "A beszélgetés nem elérhető; fájl nem tölthető fel",
        "file.notStaged": "A fájl feltöltése nem fejeződött be; vedd fel újra, és próbáld megint",
        "file.label": "Fájl",
        "context.aria": "A kontextus {percent} része használt",
        "context.used": "a kontextusból használt",
        "context.system": "Rendszerprompt",
        "context.tools": "Eszközdefiníciók",
        "context.messages": "Üzenetek",
        "settings.enter.title": "Küldési viselkedés elfoglaltság közben",
        "settings.enter.description": "Mit tesz az Enter és a Küldés gomb, amíg az ügynök fut; a Cmd/Ctrl+Enter a másik viselkedést használja",
        "settings.enter.queue": "Sorba állítás",
        "settings.enter.steer": "Átirányítás",
        "access.preset.readOnly": "Csak olvasás",
        "access.preset.workspaceWrite": "Írás a munkaterületen",
        "access.preset.fullAccess": "Teljes hozzáférés",
        "access.confirm.title": "Bekapcsolod a teljes hozzáférést?",
        "access.confirm.description": "A teljes hozzáférés csökkenti a megerősítési lépéseket, és az ügynök több műveletet hajthat végre közvetlenül, beleértve az érzékeny műveleteket, fájlmódosításokat vagy külső parancsokat. Csak akkor használd, ha megbízol a jelenlegi feladatban.",
        "access.confirm.acknowledge": "Értem a kockázatokat, és folytatni akarom",
        "access.confirm.cancel": "Mégse",
        "access.confirm.enable": "Teljes hozzáférés bekapcsolása",
        "hero.headline": "Az ismeretlenbe",
        "hero.preview": "Előnézet",
        "hero.chooseWorkspace": "Munkaterület választása",
        "session.hierarchy": "Beszélgetések hierarchiája",
        "todo.title": "Teendők",
        "todo.progress.done": "{done} kész",
        "todo.progress.active": "{active} folyamatban",
        "todo.progress.pending": "{pending} várakozik",
        "todo.rowTitle": "Teendőlista frissítése",
        "todo.completed": "{done}/{total} kész",
        "command.attachmentsUnsupported": "/{command} nem fogad mellékletet; előbb távolítsd el őket",
        "ask.rowTitle": "Kérdés feltevése",
        "ask.waiting": "várakozik",
        "ask.cancelled": "megszakítva",
        "ask.cancelledDetail": "Ezt a kérdéssort a válaszok beküldése előtt megszakították.",
        "ask.interrupted": "félbeszakítva",
        "ask.interruptedDetail": "Ezt a kérdéssort a válaszok beküldése előtt félbeszakították.",
        "ask.answered": "{answered}/{total} megválaszolva",
        "ask.skipped": "Nincs megválaszolva",
        "bash.running": "Fut",
        "bash.failed": "Hiba",
        "bash.stopped": "Leállítva",
        "row.running": "Fut",
        "row.failed": "Hiba",
        "row.stopped": "Leállítva",
        "row.input": "BE",
        "row.output": "KI",
        "row.inspect": "Megtekintés",
        "tool.title.search": "Keresés",
        "tool.title.read": "Olvasás",
        "tool.title.bash": "Bash",
        "tool.title.write": "Írás",
        "tool.title.edit": "Szerkesztés",
        "tool.title.code": "Kód",
        "tool.title.generic": "Eszközhívás",
        "tool.title.inspect": "Megtekintés",
        "tool.title.runCordis": "Cordis plugin futtatása",
        "tool.title.stopCordis": "Cordis plugin leállítása",
        "tool.title.removeCordis": "Cordis plugin eltávolítása",
        "tool.title.pwsh": "Pwsh",
        "tool.title.readImage": "Kép olvasása",
        "tool.title.grep": "Grep",
        "tool.title.glob": "Glob",
        "tool.title.webSearch": "Keresés",
        "tool.title.webFetch": "Letöltés",
        "diff.files.one": "{count} fájl",
        "diff.files.other": "{count} fájl",
        "diff.collapseAria": "Diff összecsukása",
        "diff.expandAria": "További {count} diff-sor kibontása",
        "diff.expandRest": "… további {count} sor",
        "read.window": "{total} sorból {shown} látható",
        "read.collapseAria": "Tartalom összecsukása",
        "read.expandAria": "További {count} sor kibontása",
        "read.expandRest": "… további {count} sor",
        "search.paths": "{shown} útvonal",
        "search.paths.truncated": "{total} útvonalból {shown} látható",
        "search.matches": "{shown} találat · {files} fájl",
        "search.matches.truncated": "{total} találatból {shown} látható · {files} fájl",
        "search.noResults": "Nincs találat",
        "search.collapseAria": "Találatok összecsukása",
        "search.expandAria": "További {count} találati sor kibontása",
        "search.expandRest": "… további {count} sor",
        "web.noResults": "Nincs találat",
        "web.sourcesTruncated": "A forráslista levágva",
        "web.http": "HTTP",
        "web.contentTruncated": "A tartalom levágva",
        "details.running": "Futás…",
        "queue.count": "{n} várakozó üzenet",
        "queue.sending": "Küldés…",
        "queue.image": "Várakozó üzenet képe",
        "queue.file": "Várakozó fájl: {name}",
        "queue.edit": "Várakozó üzenet szerkesztése",
        "queue.edit.unsupported": "Nem szöveges tartalmat tartalmaz; a szerkesztés még nem támogatott",
        "queue.save": "Várakozó üzenet mentése",
        "queue.cancelEdit": "Szerkesztés elvetése",
        "queue.remove": "Várakozó üzenet eltávolítása",
        "queue.steer": "Várakozó üzenet átirányítása",
        "queue.steer.unavailable": "Az átirányítás csak akkor érhető el, amíg az ügynök fut",
        "queue.editFailed": "A szerkesztés nem sikerült: lehet, hogy az üzenet elküldése már elkezdődött.",
        "queue.removeFailed": "Az eltávolítás nem sikerült: lehet, hogy az üzenet elküldése már elkezdődött.",
        "queue.steerFailed": "Az átirányítás nem sikerült. Próbáld újra.",
        "terminal.signal": "{signal} szignál",
        "terminal.exitCode": "{code} kilépési kód",
        "terminal.running": "Fut",
        "terminal.failed": "Hiba",
        "terminal.done": "Kész",
        "terminal.noOutput": "Nincs kimenet",
        "terminal.collapseAria": "Kimenet összecsukása",
        "terminal.expandAria": "A maradék {n} kimeneti sor kibontása",
        "terminal.expandRest": "… további {n} sor",
        "terminal.sendInput": "(bemenet küldése)",
        "terminal.session": "Terminál {sessionId}"
      },
      /** Cordis plugin cards and panel — this is how the UI itself is extended. */
      "cordis": {
        "row.defineTitle": "Cordis plugin regisztrálása",
        "row.runTitle": "Cordis plugin futtatása",
        "row.updateTitle": "Cordis plugin frissítése",
        "row.stopTitle": "Cordis plugin leállítása",
        "row.removeTitle": "Cordis plugin eltávolítása",
        "purpose.missing": "(nincs megadott cél)",
        "status.idle": "Kész",
        "status.awaitingApproval": "Jóváhagyásra vár",
        "status.failed": "A futás nem sikerült",
        "status.clientPending": "A kliens aktiválásra kész",
        "status.running": "Fut",
        "status.removed": "Eltávolítva",
        "status.superseded": "Újabb futás érhető el",
        "run.removed": "Ez a csomag már nem létezik",
        "run.superseded": "Alább egy újabb futáskártya érhető el",
        "panel.hint": "A futtatás vezérlői a Beállítások feletti Cordis panelen vannak",
        "panel.plugins.aria": "Cordis pluginok",
        "panel.approvals.aria": "Cordis jóváhagyások",
        "panel.trigger": "Cordis plugin",
        "panel.runningCount": "{count} fut",
        "panel.title": "Cordis pluginok",
        "panel.empty": "Még nincs definiált plugin",
        "panel.loading": "Olvasás…",
        "panel.readFailed": "A pluginlistát nem sikerült beolvasni: {message}",
        "panel.group.current": "Ez a beszélgetés",
        "panel.group.others": "Más beszélgetések",
        "panel.version": "Verzió",
        "panel.current": "Jelenlegi: {packageId}",
        "panel.next": "Következő: {packageId}",
        "action.approve": "Engedélyezés",
        "action.approveOnce": "Csak ennek a verziónak az engedélyezése",
        "action.approvePlugin": "A plugin jövőbeli verzióinak engedélyezése",
        "action.decline": "Elutasítás",
        "action.run": "Futtatás",
        "action.stop": "Leállítás",
        "action.remove": "Eltávolítás",
        "action.retry": "Újra",
        "action.rollback": "Visszaállítás",
        "action.inspect": "Megtekintés",
        "render.failedAbdicated": "A(z) {slot} helyen a megjelenítés nem sikerült; az alapértelmezett felület állt vissza:",
        "render.failedHeld": "A(z) {slot} helyen a megjelenítés nem sikerült:",
        "a11y.defining": "A plugin definiálása",
        "a11y.failed": "A definiálás nem sikerült",
        "a11y.stopped": "A definiálás megszakadt",
        "body.source": "Plugin forráskódja",
        "body.hostCode": "Host",
        "body.clientCode": "Kliens",
        "body.output": "Eredmény",
        "body.copy": "Másolás",
        "body.copied": "Kimásolva"
      },
      /** Delivered files and "present" rows. */
      "deliverables": {
        "presented.nativeUnavailable": "Ehhez a fájlhoz nincs elérhető host-útvonal. Az oldalsávban nézheted meg.",
        "presented.revealError": "A fájlkezelőben nem sikerült megjeleníteni. Próbáld újra.",
        "presented.directoryError": "A tartalmazó mappát nem sikerült megnyitni. Próbáld újra.",
        "presented.directoryOpening": "A tartalmazó mappa megnyitása…",
        "presented.directoryOpened": "A tartalmazó mappa megnyitása kérve",
        "presented.revealed": "A fájlkezelőben való megjelenítés kérve",
        "presented.revealing": "Megjelenítés a fájlkezelőben…",
        "presented.unavailable": "Ezen a hoston nincs asztali környezet fájlok vagy mappák megnyitásához",
        "presented.retry": "Újra",
        "presented.hostError": "A host asztali adatait nem sikerült beolvasni",
        "presented.directory": "Tartalmazó mappa megnyitása",
        "presented.explorer": "Megjelenítés a Fájlkezelőben",
        "presented.finder": "Megjelenítés a Finderben",
        "presented.defaultApp": "Megnyitás az alapértelmezett alkalmazással",
        "presented.more": "További fájlműveletek: {name}",
        "presented.action": "Megnyitás",
        "presented.preview": "Előnézet az oldalsávban",
        "presented.previewButton": "A(z) {name} megnyitása az oldalsávban",
        "presented.previewCard": "A(z) {name} előnézete az oldalsávban",
        "presented.all": "Mind a(z) {count} fájl",
        "presented.expandAria": "Mind a(z) {count} átadott fájl megjelenítése",
        "presented.collapse": "Összecsukás",
        "presented.collapseAria": "Az átadott fájlok összecsukása",
        "presented.opening": "Megnyitás…",
        "presented.opened": "Megnyitva az alapértelmezett alkalmazásban",
        "presented.error": "A megnyitás nem sikerült. Kattints az újrapróbáláshoz.",
        "presented.file": "Fájl",
        "row.title": "Fájlok átadása",
        "row.running": "Átadás",
        "row.ok": "Átadva",
        "row.error": "Az átadás nem sikerült",
        "row.stopped": "Megszakítva",
        "row.inspect": "Hívás megtekintése",
        "presented.open": "A(z) {name} megnyitása az alapértelmezett alkalmazással",
        "produced.label": "Módosított fájlok",
        "produced.moreOne": "+ 1 fájl",
        "produced.more": "+ {count} fájl",
        "produced.open": "A(z) {name} megnyitása"
      },
      /** Subagent tree and its read-only states. */
      "subagent": {
        "diagnostic.corrupt": "sérült beszélgetésrekord",
        "diagnostic.unsupported": "nem támogatott alügynök-rekordverzió",
        "diagnostic.unavailable": "a beszélgetésrekord átmenetileg nem elérhető",
        "duration.seconds": "{seconds} mp",
        "duration.minutes": "{minutes} p {seconds} mp",
        "duration.hours": "{hours} ó {minutes} p {seconds} mp",
        "duration.days": "{days} nap",
        "duration.daysHours": "{days} nap {hours} ó",
        "duration.months": "~{months} hó",
        "duration.monthsDays": "~{months} hó {days} nap",
        "duration.years": "~{years} év",
        "duration.yearsMonths": "~{years} év {months} hó",
        "duration.exactDays": "{days} nap {hours} ó {minutes} p {seconds} mp",
        "duration.exactTitle": "Teljes aktív időtartam: {duration}",
        "tokens.thousand": "{value} e",
        "tokens.million": "{value} M",
        "tokens.total": "{value} zseton",
        "loading.label": "Alügynökök betöltése…",
        "loading.aria": "Alügynökök betöltése",
        "load.error": "Az alügynököket nem sikerült betölteni",
        "retry": "Újra",
        "mode.oneShot": "egyszeri",
        "mode.continuable": "folytatható",
        "activity.running": "fut",
        "activity.inactive": "nem fut",
        "branch.collapse": "{label} leszármazottak összecsukása",
        "branch.expand": "{label} leszármazottak kibontása",
        "count.total.one": "{count} alügynök",
        "count.total.other": "{count} alügynök",
        "count.running.one": "{count} alügynök fut",
        "count.running.other": "{count} alügynök fut",
        "switcher.aria": "Alügynök váltása: {title}",
        "tree.aria": "Alügynök beszélgetések",
        "readonly.oneShot.title": "Egyszeri alügynök rekordja",
        "readonly.title": "Ez az alügynök egyelőre csak olvasható",
        "readonly.oneShot.body": "Az egyszeri feladatok nem fogadnak további üzeneteket; itt a teljes végrehajtási rekordot nézheted át.",
        "readonly.body": "A szülő beszélgetés offline; nyisd meg újra az üzenetküldés folytatásához."
      },
      /** Right-hand dock: tabs, panes, fullscreen. */
      "sidebarRight": {
        "chrome.expand": "Oldalsáv megnyitása",
        "chrome.expandAria": "Jobb oldalsáv megnyitása",
        "chrome.collapse": "Oldalsáv összecsukása",
        "chrome.collapseAria": "Jobb oldalsáv összecsukása",
        "chrome.toFullscreen": "Teljes képernyő",
        "chrome.exitFullscreen": "Kilépés a teljes képernyőből",
        "dock.emptyPane": "Üres panel",
        "dock.splitPane": "Osztás",
        "dock.splitPaneDisabled": "Két panel a maximum",
        "dock.splitPaneNarrow": "Nincs elég szélesség az osztáshoz; szélesítsd az oldalsávot",
        "dock.closeTab": "Bezárás",
        "dock.addTab": "Új lap",
        "dock.dockFloat": "Vissza az oldalsávba",
        "dock.closeFloat": "Bezárás",
        "dock.drop.center": "Áthelyezés ide",
        "dock.drop.left": "Bal oldali osztás hozzáadása",
        "dock.drop.right": "Jobb oldali osztás hozzáadása",
        "dock.drop.top": "Felső osztás hozzáadása",
        "dock.drop.bottom": "Alsó osztás hozzáadása",
        "tab.guide.title": "Kezdés",
        "tab.unavailable": "Ezt a tartalomtípust itt még semmi nem tudja megjeleníteni."
      },
      /** Workflow run cards. */
      "workflowRun": {
        "run.title": "{name}",
        "run.members.one": "{count} tag",
        "run.members.other": "{count} tag",
        "run.empty": "Egy tag sem indult el",
        "phase.unassigned": "Fázis nélkül",
        "phase.empty": "Üres fázisnév",
        "statusCount.running": "{count} fut",
        "statusCount.completed": "{count} kész",
        "statusCount.failed": "{count} hiba",
        "statusCount.cancelled": "{count} megszakítva",
        "statusCount.interrupted": "{count} félbeszakítva",
        "member.empty": "Üres tagnév",
        "member.open": "A(z) {name} megnyitása",
        "status.running": "Fut",
        "status.completed": "Kész",
        "status.failed": "Hiba",
        "status.cancelled": "Megszakítva",
        "status.interrupted": "Félbeszakítva"
      },
      /** Scheduled reminders. */
      "schedule.catalog": {
        "trigger.one": "{count} emlékeztető",
        "trigger.other": "{count} emlékeztető",
        "list.aria": "Aktív emlékeztetők",
        "status.scheduled": "Ütemezve",
        "status.overdue": "Lejárt",
        "frequency.once": "Egyszer",
        "frequency.every": "Minden {value} {unit}",
        "unit.day.one": "nap",
        "unit.day.other": "nap",
        "unit.hour.one": "óra",
        "unit.hour.other": "óra",
        "unit.minute.one": "perc",
        "unit.minute.other": "perc",
        "unit.second.one": "másodperc",
        "unit.second.other": "másodperc",
        "relative.now": "Most esedékes",
        "relative.future": "{value} {unit} múlva",
        "relative.overdue": "{value} {unit} késésben"
      },
      /** Background job counters. */
      "dsh-client-ui-jobs": {
        "count.live.one": "{count} háttérfeladat fut",
        "count.live.other": "{count} háttérfeladat fut",
        "count.idle.one": "{count} háttérfeladat",
        "count.idle.other": "{count} háttérfeladat",
        "list.aria": "Háttérfeladatok",
        "status.running": "fut",
        "status.stopping": "leállítás alatt",
        "status.completed": "kész",
        "status.killed": "megszakítva",
        "status.failed": "hiba",
        "duration.seconds": "{seconds} mp",
        "duration.minutes": "{minutes} p {seconds} mp",
        "duration.hours": "{hours} ó {minutes} p",
        "duration.title.live": "{duration} ideje fut",
        "duration.title.done": "{duration} ideig tartott"
      },
      /** Default permission mode for new sessions. */
      "dsh-client-ui-permission-presets": {
        "title": "Jogosultság",
        "description": "Az új beszélgetések alapértelmezett jogosultsági módjának kiválasztása",
        "loading": "Betöltés",
        "unavailable": "Nem elérhető",
        "preset.readOnly": "Csak olvasás",
        "preset.workspaceWrite": "Írás a munkaterületen",
        "preset.fullAccess": "Teljes hozzáférés",
        "confirm.title": "Bekapcsolod a teljes hozzáférést?",
        "confirm.description": "A teljes hozzáférés révén az új beszélgetések kevesebb megerősítési lépést kérnek, és több műveletet hajtanak végre közvetlenül, beleértve az érzékeny műveleteket, fájlmódosításokat vagy külső parancsokat. Csak akkor használd, ha megbízol a következő feladatokban.",
        "confirm.acknowledge": "Értem a kockázatokat, és folytatni akarom",
        "confirm.cancel": "Mégse",
        "confirm.enable": "Teljes hozzáférés bekapcsolása"
      },
      /** Appearance and font size settings. */
      "dsh-client-ui-theme": {
        "appearance.title": "Megjelenés",
        "appearance.light": "Világos",
        "appearance.dark": "Sötét",
        "appearance.system": "Rendszer",
        "fontSize.title": "Betűméret",
        "fontSize.description": "Csak a beszélgetés tartalmára hat",
        "fontSize.unit": "px",
        "fontSize.increase": "Betűméret növelése",
        "fontSize.decrease": "Betűméret csökkentése"
      },
      /** `/` and `@` trigger suggestions. */
      "dsh-client-ui-input-trigger": {
        "command": "Parancsok",
        "skill": "Készségek",
        "subagent": "Alügynökök",
        "loading": "Betöltés…",
        "drill.aria": "Mappa böngészése",
        "drill.hint": "Mappa böngészése",
        "drill.key": "Tab",
        "crumbs.aria": "Mappanavigáció",
        "suggestions.aria": "Javaslatok"
      },
      /** Trajectory view: the per-request timeline and record inspector. */
      "trajectory": {
        "view.trajectory": "Pálya",
        "toolbar.aria": "Pálya eszköztára",
        "toolbar.duration": "Időtartam",
        "toolbar.useActualDuration": "Valós időtartam használata",
        "toolbar.useEqualWidth": "Egyenlő szélességű műveletek",
        "toolbar.actualTime": "Valós idő",
        "toolbar.turns": "Körök",
        "toolbar.expandTurns": "Körök kibontása",
        "toolbar.collapseTurns": "Körök összecsukása",
        "toolbar.calls": "Hívások",
        "toolbar.expandCalls": "Hívások kibontása",
        "toolbar.collapseCalls": "Hívások összecsukása",
        "toolbar.search": "Keresés a pályán",
        "toolbar.searchPlaceholder": "Keresés",
        "kind.system": "RENDSZER",
        "kind.user": "FELHASZNÁLÓ",
        "kind.context": "KONTEXTUS",
        "kind.compacted": "TÖMÖRÍTVE",
        "kind.message": "Üzenet",
        "kind.assistant": "ASSZISZTENS",
        "kind.tool": "ESZKÖZ",
        "kind.subtool": "ALESZKÖZ",
        "kind.sub": "Al-",
        "column.input": "Bemenet",
        "column.output": "Kimenet",
        "column.think": "Gondolkodás",
        "column.time": "Idő",
        "column.model": "Modell",
        "column.tools": "Eszközök",
        "turn.label": "{turn}. kör",
        "section.betweenTurns": "Körök között",
        "group.message": "Üzenet",
        "group.step": "{step}. lépés",
        "group.compaction": "{seq}. tömörítés",
        "status.failed": "Hiba",
        "status.pending": "Várakozik",
        "status.completed": "Kész",
        "timing.notAvailable": "Nem elérhető",
        "timing.notRecorded": "Nincs rögzítve",
        "timing.stepStartUnavailable": "A lépés kezdete nem elérhető",
        "timing.firstTokenUnavailable": "Az első zseton nem elérhető",
        "timing.usageUnavailable": "A használat nem elérhető",
        "timing.outputTokensUnavailable": "A kimeneti zsetonok nem elérhetők",
        "timing.durationTooShort": "Az időtartam túl rövid",
        "timing.showLocalTime": "Helyi idő megjelenítése",
        "timing.showUnixTimestamp": "Unix időbélyeg megjelenítése",
        "timing.started": "Kezdés",
        "timing.totalDuration": "Teljes időtartam",
        "timing.ttft": "TTFT",
        "timing.generation": "Generálás",
        "timing.throughput": "Átbocsátás",
        "timing.duration": "Időtartam",
        "timing.source": "Időmérés forrása",
        "timing.sessionTimestamps": "Beszélgetés időbélyegei",
        "timing.sessionTimestampsRunning": "Beszélgetés időbélyegei (fut)",
        "timing.request": "Kérés időzítése",
        "unit.milliseconds": "{value} ms",
        "unit.seconds": "{value} mp",
        "unit.tokens": "{value} zseton",
        "unit.tokensPerSecond": "{value} zseton/s",
        "usage.tokens": "Zsetonok",
        "usage.reasoning": "Következtetés",
        "usage.content": "Tartalom",
        "usage.notReported": "A használat nincs jelentve",
        "usage.input": "Bemenet",
        "usage.cached": "Gyorsítótárazott",
        "usage.cacheCreated": "Gyorsítótár létrehozva",
        "usage.other": "Egyéb",
        "usage.output": "Kimenet",
        "usage.thisRequest": "Ez a kérés",
        "usage.sessionCumulative": "Beszélgetés összesen",
        "options.notRecorded": "A beállítások nincsenek rögzítve",
        "options.json": "Kérésbeállítások JSON",
        "source.unknown": "Ismeretlen",
        "source.user": "Felhasználó",
        "source.plugin": "Plugin",
        "source.pluginNamed": "Plugin · {plugin}",
        "source.goal": "Cél",
        "source.goalRound": "Cél · {round}. kör",
        "source.notRecorded": "A forrás nincs rögzítve",
        "source.messageJson": "Üzenetforrás JSON",
        "tab.summary": "Összefoglaló",
        "tab.rawOutput": "Nyers kimenet",
        "tab.preview": "Előnézet",
        "tab.raw": "Nyers",
        "tab.source": "Forrás",
        "tab.payload": "Terhelés",
        "tab.result": "Eredmény",
        "tab.schema": "Séma",
        "tab.timing": "Időzítés",
        "tab.diff": "Diff",
        "tab.systemPrompt": "Rendszerprompt",
        "tab.tools": "Eszközök",
        "tab.options": "Beállítások",
        "tab.usage": "Használat",
        "record.toolCallOnly": "(csak eszközhívás)",
        "record.noContent": "Nincs tartalom",
        "record.noPayload": "Nem rögzült terhelés",
        "record.noResult": "Nem rögzült eredmény",
        "record.noOutput": "Nincs kimenet",
        "record.schemaUnavailable": "A séma nem elérhető",
        "record.parameters": "Paraméterek",
        "record.resultJson": "Eredmény JSON",
        "record.json": "JSON",
        "record.parametersJson": "paraméterek JSON",
        "record.namedParametersJson": "{name} paraméterek JSON",
        "record.payloadJson": "Terhelés JSON",
        "record.outputJson": "Eredmény JSON",
        "record.thinking": "Gondolkodás",
        "record.systemPromptMissing": "Ebben a kérésben nincs rendszerprompt",
        "record.toolsMissing": "Ebben a kérésben nincsenek eszközök",
        "record.systemPrompt": "Rendszerprompt",
        "record.tools": "Eszközök",
        "block.openSummary": "A(z) #{index}. blokk eszközhívás-összefoglalójának megnyitása",
        "block.openSummaryTitle": "Eszközhívás-összefoglaló megnyitása",
        "block.label": "#{index}. blokk {type}",
        "history.loadingTrajectory": "Pálya betöltése…",
        "history.loadingEarlier": "Korábbi előzmények betöltése…",
        "history.loadingEarlierAria": "Korábbi előzmények betöltése…",
        "history.loadEarlier": "Korábbi előzmények betöltése",
        "history.clickToLoadEarlier": "Kattints a korábbi előzmények betöltéséhez",
        "request.label": "#{request}. kérés",
        "request.labelCompaction": "#{request}. kérés · tömörítés",
        "request.compaction": "Tömörítés · {section}",
        "request.compactionPurpose": "Tömörítés",
        "request.retryProgress": "{retry} / {maximum}",
        "request.collapsedSummary": "Összecsukott {kind} összefoglaló, {summary}",
        "request.collapsedTurn": "kör",
        "request.collapsedAssistant": "asszisztens",
        "request.rowAria": "{request}{kind}, {content}",
        "request.rowPrefix": "{request}. kérés, ",
        "request.rowAriaCompaction": "{request}. kérés, tömörítés",
        "request.noContent": "nincs tartalom",
        "summary.toolCalls.one": "{count} eszközhívás",
        "summary.toolCalls.other": "{count} eszközhívás",
        "summary.steps.one": "{count} lépés",
        "summary.steps.other": "{count} lépés",
        "details.event": "Esemény részletei",
        "details.resize": "Átméretezési esemény részletei",
        "details.resizeTitle": "Húzd az átméretezéshez. Dupla kattintás az visszaállításhoz.",
        "details.close": "Részletek bezárása",
        "details.status": "Állapot",
        "details.purpose": "Rendeltetés",
        "details.provider": "Szolgáltató",
        "details.model": "Modell",
        "details.toolCalls": "Eszközhívások",
        "details.subtoolCalls": "Aleszköz-hívások",
        "details.error": "Hiba",
        "details.failure.auth": "Az API-kulcs érvénytelen",
        "details.retry": "Újrapróbálás",
        "details.scheduled": "Ütemezve",
        "details.retryDelay": "Újrapróbálás késleltetése",
        "details.result": "Eredmény",
        "details.compacted": "Tömörítve",
        "details.assistantMessage": "Asszisztens üzenete",
        "details.source": "Forrás",
        "details.hierarchy": "Hierarchia",
        "details.toolCall": "Eszközhívás",
        "timeline.aria": "Pálya idővonala",
        "timeline.overviewAria": "Idővonal áttekintése; húzd vízszintesen az események fókuszálásához",
        "timeline.noTimingData": "Nincs időzítési adat",
        "timeline.total": "Összesen {duration}",
        "timeline.started": "Kezdés: {time}",
        "timeline.ttftDecoding": "TTFT {ttft} · Dekódolás {decoding}",
        "layout.compacting": "Kontextus tömörítése…",
        "layout.compactionFailed": "A tömörítés nem sikerült",
        "layout.compacted": "Kontextus tömörítve",
        "layout.toolCallOnly": "Csak eszközhívás",
        "layout.imageOnly": "Képek ×{count}",
        "layout.fileAttachments": "Fájlok ×{count}",
        "layout.initialSystemPrompt": "Kezdeti rendszerprompt",
        "layout.systemPromptUpdated": "Rendszerprompt frissítve",
        "layout.toolsUpdated": "Eszközök frissítve",
        "layout.systemPromptAndToolsUpdated": "Rendszerprompt és eszközök frissítve",
        "layout.compactionInterrupted": "A tömörítés a befejezés előtt megszakadt."
      }
    };

    /** Hungarian strings (default for this installation). */
    var hu = {
      "turns": "kör",
      "steps": "lépés",
      "token": "zseton",
      "cache": "gyorsítótár",
      "cost": "költség",
      "dailyAverage": "napi átlag",
      "balance": "egyenleg",
      "balanceLoading": "betöltés…",
      "balanceUnavailable": "nem elérhető",
      "balanceTitle": "Élő egyenleg a DeepSeek számláról, szerveroldali lekérdezéssel.",
      "balanceErrorTitle": "A szerveroldali egyenleg-lekérdezés nem sikerült: ",
      "spendPair": "DSH / Ali / OpenR",
      "spendPairTitle": "Három szám, balról jobbra: a DeepSeek számlán ELÉRHETŐ egyenleg, az Alibaba kifizetendő tartozása (−), az OpenRouter pay-as-you-go egyenlege. Két tizedesre kerekítve, hogy elférjen a láblécen; a részletek lentebb. A három szám a szolgáltató számláján lévő, szinkronizált összeg — azon nincs áfaszorzó —, a lentebbi, számított költségek viszont BRUTTÓK (27% áfa, a DeepSeeknél +6%).",
      "spendPairOpenRouter": "OpenRouter egyenleg: {balance} USD (feltöltött {total} − elhasznált {used}). A 10 USD-s egyszeri vásárlás felett a :free modellek napi kerete 1000, alatta 50.",
      "spendPairOpenRouterMissing": "OpenRouter egyenleg: nem elérhető ({error}).",
      "spendPairBalance": "DeepSeek egyenleg (a grátisszal együtt): {balance} {currency} — a konzollal egyező, elérhető összeg.",
      "spendPairBalanceBreakdown": "Bontás: feltöltött {toppedUp} + jóváírt (grátisz) {granted} = {total}.",
      "spendPairBill": "Alibaba számla ({cycle}): {amount} {currency} fizetendő.",
      "spendPairBillCycle": "Ciklus zárása: {close} — {daysLeft} nap; a terhelés a zárás után esedékes.",
      "spendPairBillAvailable": "Elérhető egyenleg: {available} · {models} modell-tétel a számlán.",
      "spendPairOutstanding": "Kifizetendő tartozás (fizetés után 0): {outstanding}.",
      "spendPairBillMissing": "Alibaba számla: nem elérhető ({error}).",
      "spendPairBillHint": "A jobb oldali érték a DSH-naplóból becsült költés.",
      "spendPairAlibaba": "Naplóból becsült költés (bruttó): -{spent} (EU {eu} · Szingapúr {sg}, keretből {sgFree}).",
      "spendPairWindow": "Ugyanezen {days} nap alatt a DeepSeek-költés {deepseek} volt (bruttó) · összesen {total}.",
      "usageProviderHead": "Szolgáltatók szerint ({days} nap)",
      "usageProviderLine": "{label}: {cost} · {requests} kérés · {tokens} zseton",
      "usageProviderFree": "{label}: ingyenes · {requests} kérés · {tokens} zseton",
      "usageAlibabaSgQuota": "Szingapúri ingyenes keret ({model}): {used} / {quota} zseton ({percent}) — jóváírva {free}, fizetve {paid}",
      "usageAlibabaNote": "Alibaba-árak: EU (Frankfurt) és Szingapúr (International) listaár.",
      "usageTaxNote": "Bruttó (fizetendő) árak: {aliVat}% magyar áfa minden szolgáltatónál, a DeepSeeknél ezen felül {dsFee}% DSH-pótdíj — szorzók: ×{dshRate} (DSH) és ×{othersRate} (Alibaba, OpenRouter). A host ezt már a számításban érvényesíti.",
      "usageGrossLine": "Minden itteni összeg BRUTTÓ (ennyit kell fizetni): {vat}% magyar áfa, a DeepSeeknél további {dsh}% DSH-pótdíj (×{dshRate}); az Alibaba és az OpenRouter ×{othersRate}. Az egyenleg a szolgáltató számláján lévő, szinkronizált összeg — azon nincs áfaszorzó.",
      "usageAlibabaNote2": "Proxy-útvonalon (worker/auto) a napló a route nevét rögzíti — ott a költség közelítés.",
      "usageBalanceLine": "DeepSeek-egyenleg (a grátisszal együtt): {balance}",
      "costTitle": "Költség: a hivatalos ártáblából, kérésenként számolva (USD).",
      "rowTitle": "Használat és költség. A költség a hivatalos ártáblából becsült érték.",
      "usageTooltipHead": "Használat és költség (becslés a hivatalos ártáblával)",
      "usageSessionCost": "Ez a beszélgetés (bruttó): {cost}",
      "usageSessionTokens": "Ez a beszélgetés: {tokens} zseton",
      "usageWindowCost": "Költség ({days} nap, bruttó): {cost}",
      "usageWindowAverage": "Napi átlag ({days} nap, bruttó): {cost}/nap",
      "usageActiveDays": "Aktív nap: {days} (átlag {cost}/nap, bruttó)",
      "usageWindowTokens": "Zseton ({days} nap): {total} — nem cache-elt {miss}, cache-találat {hit}, kimenet {out}",
      "usageWindowRequests": "Kérések: {count}",
      "usageSavingsHead": "Megtakarítás — delegált munka az ingyenes láncon",
      "usageSavingsAmount": "Megtakarítás: {saved} (bruttó — ennyibe került volna a fizetős úton)",
      "usageSavingsShare": "Delegálva: {delegated} / {total} kérés ({share})",
      "usageSavingsDetail": "Delegált költség (bruttó): {cost} · baseline {model}: {baseline} · {sessions} alügynök-session",
      "usageSavingsNone": "Ebben az időszakban még nincs delegált munka",
      "usageDelegatedFree": "Ingyenes láncon: {requests} kérés · {cost} · {sessions} session",
      "usageDelegatedPaid": "Delegálva, de fizetős route-on: {requests} kérés · {cost} (nincs megtakarítás)",
      "usageDelegatedModel": "{tag} {model}: {requests} kérés · {cost}",
      "usageDelegatedFreeTag": "ingyenes",
      "usageDelegatedPaidTag": "fizetős",
      "usageDelegatedLast": "Utolsó delegálás: {when}",
      "usageLoading": "A 30 napos használat betöltése…",
      "usageUnavailable": "A 30 napos összesítő nem érhető el — a host fél még a régi verzió (indítsd újra a szervert).",
      "usagePeakNote": "Csúcsidő csak hétköznap van, magyar idő szerint {window}; hétvégén és kínai ünnepnapokon mindig völgyidőszak (fél ár).",
      "offPeak": "völgyidőszak",
      "peak": "csúcsidőszak",
      "switch": "váltás ",
      "today": "ma ",
      "tomorrow": "holnap ",
      "dayAfterTomorrow": "holnapután ",
      "daysLater": " nap múlva ",
      "unknown": "?",
      "later": "később",
      "langSwitchToEnglish": "Váltás angol nyelvre",
      "langSwitchToHungarian": "Váltás magyar nyelvre",
      "themeSwitchToLight": "Váltás világos módra",
      "themeSwitchToDark": "Váltás sötét módra",
      "gitOpen": "Git repók és előzmények",
      "gitTitle": "Git repók ebben a munkaterületen",
      "gitError": "Hiba: ",
      "gitNoRepositories": "Ebben a munkaterületen nem találtam git repót.",
      "gitNoWorkspace": "Nincs kiválasztott munkaterület.",
      "gitChanged": "módosított: ",
      "gitUntracked": "új: ",
      "refreshPage": "Felület frissítése (újratöltés)",
      "langHungarian": "Magyar nyelv",
      "gitPublic": "Nyilvános",
      "gitPrivateShort": "titkos",
      "gitPublicShort": "nyilvános",
      "gitCommitDisabled": "Nincs mit commitolni",
      "gitPushDisabled": "Nincs feltolatlan commit",
      "deployNow": "Élesítés: a profil-patch újraírása, majd azonnali újraindítás (a rendszertálca ikon végzi el)",
      "restartRunning": "Újraindítás…",
      "restartStarted": "Újraindítás elindult…",
      "deployRunning": "Élesítés…",
      "deployRestarting": "Újraindítás az élesítéshez…",
      "deployStarted": "Élesítés elindult…",
      "deployFailed": "Az élesítés nem indult el",
      "sshOpen": "SSH kapcsolatok és kulcsok",
      "sshTitle": "SSH beállítások",
      "sshDirectory": "Könyvtár:",
      "sshConnections": "Kapcsolatok",
      "sshNoConnections": "Nincs kapcsolat a ~/.ssh/config fájlban.",
      "sshKeys": "Kulcsok (ujjlenyomat)",
      "sshNoKeys": "Nincs nyilvános kulcs a ~/.ssh mappában.",
      "sshKnownHosts": "Ismert hosztok:",
      "sshAgentKeys": "Az agentben lévő kulcsok",
      "sshNoDirectory": "Nincs ~/.ssh könyvtár:",
      "sshConnect": "Kapcsolódás",
      "sshTesting": "Kapcsolódás…",
      "sshTest": "Teszt",
      "sshWorking": "Dolgozom…",
      "sshDisconnect": "Lecsatlakozás",
      "sshConnectHint": "Élő SSH munkamenet nyitása ehhez a kapcsolathoz",
      "sshDisconnectHint": "Az élő SSH munkamenet bontása",
      "sshConnected": "A munkamenet nyitva",
      "sshDisconnected": "A munkamenet lezárva",
      "sshSessionLive": "élő munkamenet",
      "sshTestOk": "A kapcsolat rendben",
      "sshTestHint": "SSH kapcsolat kipróbálása (batch mód, 15 másodperc)",
      "sshTestNoHostName": "Ennek a bejegyzésnek nincs HostName mezője, ezért nem tesztelhető",
      "sshEditConfig": "config szerkesztése",
      "sshEditConfigHint": "A ~/.ssh/config megnyitása a beépített szerkesztőben",
      "sshEditorTitle": "SSH config szerkesztése",
      "sshEditorHint": "Mentés előtt biztonsági másolat készül a fájlról.",
      "sshEditorClose": "Bezárás",
      "sshSaving": "Mentés…",
      "cmdOpen": "Terminál és futtatható parancsok",
      "cmdTitle": "Terminálok",
      "cmdGuideDescription": "Parancsok futtatása a munkaterületen, külső terminálablak nélkül",
      "cmdQuickRun": "Gyorsparancs futtatása új terminálban",
      "cmdQuickRemove": "Gyorsparancs törlése",
      "cmdQuickHint": "Ments el egy parancsot a 💾 gombbal, és legközelebb egy kattintás lesz.",
      "cmdRunHint": "Új terminál indítása ezzel a paranccsal",
      "cmdSaveHint": "A parancs mentése gyorsparancsként (a 💾 gombbal)",
      "cmdRunsHint": "A futó terminálok állapotának frissítése",
      "cmdClearHint": "A lezárt terminálok eltávolítása a panelről",
      "cmdNoRunnables": "Nincs mentett gyorsparancs. Írj be egyet lent, és mentsd el a 💾 gombbal.",
      "cmdPlaceholder": "Parancs (Enter = futtatás, Ctrl+Enter = mentés gombként)",
      "cmdPlaceholderHint": "Többsoros parancs is beírható: Enter futtat, Shift+Enter új sort nyit, Ctrl+Enter gyorsparancsként menti a teljes blokkot.",
      "cmdNewTerminalHint": "Új üres terminál indítása a munkaterület gyökerében",
      "cmdRun": "Futtatás",
      "cmdSave": "Mentés gombként",
      "cmdStop": "Leállítás",
      "cmdRunning": "Fut…",
      "cmdTerminals": "terminál",
      "cmdRunningShort": "fut",
      "cmdNoTerminals": "Még nincs terminál. Indíts egyet a fenti gombokkal vagy a parancssorral.",
      "cmdNewTerminal": "Új terminál indítása",
      "cmdSelectTerminal": "Ez a terminál lesz a kijelölt",
      "cmdCloseTerminal": "Terminál bezárása (futó parancsot leállítja)",
      "cmdZoomIn": "Kibontás a teljes szélességre",
      "cmdZoomOut": "Vissza a rácsba",
      "cmdSearchPlaceholder": "Szűrés a kimenetben…",
      "cmdSearchHint": "A kimenet szűrése a keresett szövegre",
      "cmdNoMatch": "(nincs egyező sor)",
      "cmdExited": "Kilépett:",
      "cmdLines": "sor",
      "cmdDirectoryHint": "A terminál munkakönyvtára:",
      "cmdRunsIn": "A parancsok ebben a mappában futnak:",
      "cmdRunsInUnknown": "Nincs ismert munkakönyvtár ehhez a nézethez.",
      "cmdStopTree": "Leállítás — a teljes folyamatfa (a shell és amit indított)",
      "cmdInterrupt": "Ctrl+C küldése: megszakítja a futó parancsot (ha nem engedelmeskedik, leáll a folyamatfa)",
      "cmdInterruptShort": "Megszakítás (Ctrl+C)",
      "cmdInterrupting": "megszakítás…",
      "cmdInterruptForceKilled": "A folyamat nem engedelmeskedett a Ctrl+C-nek, ezért a teljes folyamatfa leállt.",
      "cmdInterruptShortcut": "Ctrl+C = megszakítás, Esc = sor törlése, Ctrl+D = bemenet vége",
      "cmdFollowTail": "Követés",
      "cmdFollowTailHint": "A kimenet végének követése. Felfelé görgetve kikapcsol; ez a gomb kapcsolja vissza, és odaugrik az utolsó sorhoz.",
      "cmdResizeHint": "Húzd az egérrel a terminál magasságának állításához (dupla kattintás: vissza az alapméretre)",
      "cmdFontFace": "Betűtípus",
      "cmdFontSize": "Betűméret",
      "cmdHiddenLines": "korábbi sor elrejtve:",
      "cmdSecretPlaceholder": "Titkos bemenet (nem látszik, amit beírsz)",
      "cmdSecretHint": "Ez a kimenet jelszóra vagy titkos adatra kérdezhet, ezért a mező most elrejti, amit beírsz — akár egy hagyományos terminál. A 🙈/👁 gombbal erre az egy válaszra megmutatható.",
      "cmdEchoShow": "Bevitel megjelenítése",
      "cmdEchoShowHint": "A beírt jelszó megmutatása erre az egy kérdésre (a következő kérdésnél újra rejtve lesz)",
      "cmdEchoHide": "Bevitel elrejtése",
      "cmdEchoHideHint": "A beírt szöveg elrejtése (jelszóhoz ez a biztonságos)",
      "cmdStdinPlaceholder": "Bemenet a futó parancsnak (Enter = küldés)",
      "cmdStdinHint": "Bemenet a futó parancsnak: a beírt szöveg látszik, akár egy terminálban. Enter = küldés, Ctrl+C = megszakítás.",
      "cmdStdinSend": "Küldés",
      "cmdStdinSendHint": "A sor elküldése a folyamat bemenetére",
      "restartHarness": "A Harness újraindítása (friss belépési token; a rendszertálca ikon végzi el, ezért nem szakad félbe)",
      "gitCommit": "Commit",
      "gitPush": "Push",
      "gitRelease": "Kiadás",
      "gitReleaseHint": "Kiadás: verzióemelés + commit + tag + push + GitHub Release. A tools\\release.ps1 fut le, kérdés nélkül (patch verzió). Parancssorból: tools\\release.cmd",
      "gitReleasing": "Kiadás indul…",
      "gitReleaseRunning": "Kiadás fut — az eredmény itt jelenik meg",
      "gitReleaseDone": "Kész: {tag} — {url}",
      "gitReleaseFailed": "A kiadás elbukott: {error} (részletek: state\\release-log.txt)",
      "gitReleaseTimeout": "A kiadás állapota 10 perc után sem érkezett meg — nézd meg a naplót: state\\release-log.txt",
      "gitReleaseIdle": "Nincs kiadási állapot (ebben a munkamenetben még nem futott kiadás).",
      "gitReleaseStale": "A kiadás folyamata leállt, de eredményt nem írt — nézd meg a naplót: state\\release-log.txt",
      "gitReleaseBusy": "Kiadás fut — a gomb addig inaktív, amíg a kiadás nem hozható létre",
      "gitReleaseBusyShort": "Kiadás fut…",
      "gitReleaseTagged": "Kiadva",
      "gitReleaseAlready": "A legújabb commit már kiadva: {tag}. Új kiadás csak ÚJ commit után készíthető — ezért a gomb inaktív.",
      "gitReleasePending": "a legutóbbi kiadás ({last}) óta {n} commit vár kiadásra",
      "gitFtp": "FTP deploy",
      "gitFtpSetup": "FTP beállítás",
      "gitFtpHint": "FTP deploy: a munkaterülethez tartozó profillal feltölti a változásokat a tárhelyre (előnézet után). Részletek az FTP fülön.",
      "gitFtpSetupHint": "Ehhez a munkaterülethez még nincs FTP-profil — kattintásra megnyílik az FTP fül, ahol felveheted.",
      "gitFtpChecking": "FTP: előnézet…",
      "gitFtpRunning": "FTP deploy fut…",
      "gitFtpDone": "FTP kész: {uploaded} feltöltve, {deleted} törölve, {size}.",
      "gitFtpNothing": "FTP: nincs mit feltölteni — minden fent van.",
      "gitFtpNeedBaseline": "FTP: nincs kiindulópont — előbb állítsd be az FTP fülön, hogy a mostani állapot már fent van.",
      "gitFtpConfirmLarge": "FTP: {n} fájl ({size}) — kattints újra a feltöltéshez.",
      "gitFtpFailed": "FTP hiba: {error}",
      "gitFtpIdle": "FTP: nincs futó művelet.",
      "gitFtpTimeout": "FTP: az állapot 20 perc után sem érkezett meg — nézd meg az FTP fül naplóját.",
      "commonLoading": "Betöltés…",
      "gitFtpBlockTitle": "FTP deploy — kiválasztott profil",
      "gitFtpRefreshPreview": "Előnézet",
      "gitFtpPreviewError": "Az előnézet nem érkezett meg: {error}",
      "gitFtpNeedBaselineShort": "Ehhez a profilhoz még nincs kiindulópont — előbb állítsd be, hogy a mostani állapot már fent van.",
      "gitFtpSetBaseline": "A mostani git állapot már fent van",
      "gitFtpBaselineDone": "Kiindulópont beállítva: {sha}",
      "gitFtpUploadCount": "{n} fájl megy fel",
      "gitFtpDeleteCount": "{n} törlődik",
      "gitFtpSizeCount": "{size}",
      "gitFtpBlockedCount": "{n} kizárt fájl (tiltó minta)",
      "gitFtpUploadLabel": "feltöltés",
      "gitFtpDeleteLabel": "törlés",
      "gitFtpMoreFiles": "… +{n} további fájl",
      "gitCommitPlaceholder": "Commit üzenet (üresen automatikus)",
      "gitAheadBehindHint": "↑ = hány commit vár feltolásra (Push), ↓ = hány commit van a távoli ágon, ami nálad még nincs meg. Ez commitok száma, nem fájloké.",
      "gitCommitFiles": "commitra:",
      "gitChangedHint": "A commit a munkaterület MINDEN változását viszi (git add -A): a fenti szám a commitba kerülő fájlok mennyisége.",
      "gitCommitLangToggle": "A commit üzenete most {lang} nyelven születik EBBEN a munkaterületben (munkaterületenként külön beállítás). Kattints a váltáshoz.",
      "gitStatusTooltip": "↑ commit feltolásra vár\n↓ commit a távoli ágon\n\nEz a szám commitokat jelent, nem fájlokat. A „commitra” szám mutatja, hány fájl kerül a következő commitba.",
      // ── beágyazott repók (2026-11-29) ───────────────────────────────────
      // A felhasználó a képen egy „köztes master” sort látott
      // (`…\tools\nav-online-invoice (master)`, januári committal) magyarázat
      // nélkül. A host megmondja a repó SZEREPÉT; a felület csak egy rövid
      // jelvényt rajzol, a magyarázat GYORSTIPP (`title`) — 2026-11-29, második
      // felhasználói észrevétel: „a többosoros tájékoztató szövegek indokolatlanok,
      // a használhatóságot rombolják”.
      "gitMainRepoBadge": "ez a munkaterület repója",
      "gitMainRepoHint": "A Commit / Push / FTP deploy / Kiadás gombok EHHEZ a repóhoz tartoznak (a munkaterület gyökere).",
      "gitNestedBadge": "beágyazott repo",
      "gitNestedExplain": "Külön git-repó a munkaterületen belül — NEM a munkaterület saját repója, ezért a fenti gombok nem rá vonatkoznak. Az ága és a commitjai a saját állapotát mutatják (ez nem deploy-bejegyzés).",
      "gitNestedOrigin": "eredet: {origin}",
      "gitNestedShallow": "sekély másolat (a klónozáskori állapot)",
      "gitNestedGitlinkNote": "a fő repó commitként rögzíti (gitlink)",
      "gitNestedIgnoredNote": "a fő repó kizárja (gitignore): idegen függőség másolata",
      "gitNestedOwn": "külön eszköz a munkaterületen",
      "gitFtpBlockHint": "Ez a blokk a TÁRHELYRE FELTÖLTÉS állapota (profil + előnézet), nem a repók commit-listája — a fenti sorok a git-repók commitjai.",
      "gitFtpLastDeploy": "utolsó feltöltés: {sha}",
      "gitFtpNoDeploy": "még nem volt feltöltés",
      // A HOST-verzió jelzése: a commit-névadás a HOSTON fut, ezért a régi
      // build (a futó Harness a bootkor tölti be a host kódot) még a régi,
      // mappa-címkés üzenetet adja. EGY rövid sor + gyorstipp (2026-11-29).
      "gitHostOldHintShort": "A host még a régi build — az új commit-névadás újraindítás után él.",
      "gitHostOldHint": "A host még a RÉGI build: az automatikus commit-üzenet most a régi, általános címkéket adja (mappanevek). Az új névadás (dokumentum-cím) a Harness következő indításától él — ⚙ → „A Harness újraindítása”. Új beszélgetés ehhez NEM elég: a host kód a Harness indulásakor töltődik be.",
      "langEnglish": "Angol nyelv",
      "ghTitle": "GitHub",
      "ghNotInstalled": "A GitHub CLI (gh) nincs telepítve a gépen.",
      "ghLogin": "Belépés GitHubra",
      "ghLoggedIn": "Bejelentkezve",
      "ghNotLoggedIn": "Nincs bejelentkezve",
      "ghLoginHint": "A gh CLI a böngészőben nyit egy bejelentkezési oldalt, és ott kell jóváhagyni.",
      "ghPickRepo": "Válassz repót a munkaterülethez",
      "ghCreateRepo": "Új repó létrehozása",
      "ghRepoName": "Repó neve",
      "ghPrivate": "Titkos (privát)",
      "ghCreate": "Létrehozás és feltöltés",
      "ghConnect": "Csatlakoztatás",
      "ghWorking": "Folyamatban…",
      "ghDone": "Kész",
      "ghCreating": "Repó létrehozása…",
      "gitPushing": "Feltolás…",
      "gitCommitting": "Commitolás…",
      "ghRefresh": "GitHub adatok frissítése",
      "approvalWaitTitle": "Jóváhagyásra vár",
      "approvalHeadline": "A(z) {tool} eszköz emelt szintű futtatást kér",
      "approvalHeadlineEscalation": "A(z) {tool} eszköz szélesebb hozzáférést kér",
      "approvalTypeLine": "Hozzáféréstípus: {type}",
      "approvalReasonLine": "Indok: {reason}",
      "approvalCommandLine": "A jóváhagyandó parancs:",
      "approvalReject": "Elutasítás",
      "approvalRejectHint": "A művelet nem fut le",
      "approvalAllowOnce": "Engedélyezés egyszer",
      "approvalAllowOnceHint": "Csak erre az egyszeri alkalomra engedélyezi",
      "approvalRememberTool": "Mindig: {tool}",
      "approvalRememberToolHint": "Ezentúl nem kérdez rá, ha a(z) {tool} eszköz ilyen típusú hozzáférést kér",
      "approvalRememberAll": "Mindig: minden eszköz",
      "approvalRememberAllHint": "Ezentúl nem kérdez rá, ha bármely eszköz ilyen típusú hozzáférést kér",
      "approvalRememberSession": "Munkamenetre",
      "approvalRememberSessionHint": "Csak ennek a beszélgetésnek az idejére engedélyezi ezt a hozzáféréstípus, és nem kérdez rá újra. Nem íródik a hozzájárulás-tárba, ezért a Harness újraindításakor (és a beszélgetés végén) elvész.",
      "approvalRememberDir": "Mappa: {name}",
      "approvalRememberDirHint": "Ezentúl nem kérdez rá, ha a(z) {tool} eszköz ebben a mappában kér ilyen hozzáférést: {path}",
      "approvalRememberFile": "Fájl: {name}",
      "approvalRememberFileHint": "Ezentúl nem kérdez rá, ha a(z) {tool} eszköz pontosan ezt a fájlt érinti: {path}",
      "approvalPathLine": "Érintett útvonal: {path}",
      "approvalPathUnavailable": "Ehhez a kéréshez nem olvasható ki útvonal a hívásból, ezért csak a munkamenetre, eszközre vagy mindenkire szóló engedély adható.",
      "approvalRememberHint": "A „Mindig” gomb elmenti ezt a hozzájárulás-típust, és legközelebb már nem kérdez rá. A „Munkamenetre” gomb csak a beszélgetés végéig érvényes, a mappa/fájl gombok pedig csak az adott helyre. Mindegyik visszavonható a 🛡 gombnál.",
      "approvalRemembering": "Megjegyzés…",
      "approvalRemembered": "Megjegyezve",
      "approvalWriteFailed": "A művelet nem sikerült:",
      "approvalPermissionsOpen": "Engedélyek (megjegyzett hozzájárulások)",
      "approvalPermissionsTitle": "Megjegyzett hozzájárulások",
      "approvalPermissionsHint": "Az itt felsorolt hozzáféréstípusokra a Harness többé nem kérdez rá: a kérést a szerver automatikusan engedélyezi. A „munkamenet” jelölésűek csak a beszélgetés végéig (a Harness újraindításáig) érvényesek, a mappa/fájl hatókörűek pedig csak az adott helyen. Visszavonás után ismét kérdezni fog.",
      "approvalNoRules": "Nincs megjegyzett hozzájárulás. A sárga jóváhagyás-kártyán a „Munkamenetre” vagy a „Mindig” gombbal vehetsz fel egyet.",
      "approvalRuleEveryTool": "minden eszközre érvényes",
      "approvalRuleTools": "csak ezekre az eszközökre: {tools}",
      "approvalRuleSession": "munkamenet — csak a beszélgetés végéig, újraindítás után elvész",
      "approvalRulePathDir": "mappa: {path}",
      "approvalRulePathFile": "fájl: {path}",
      "approvalRuleUsed": "alkalmazva: {count}×",
      "approvalRuleCreated": "létrehozva: {date}",
      "approvalRevoke": "Visszavonás",
      "approvalRefresh": "Frissítés",
      "approvalClearAll": "Összes törlése",
      "approvalClearAllHint": "Minden megjegyzett hozzájárulás törlése (ezután minden kérés ismét kérdez)",
      "approvalLogTitle": "Automatikus engedélyezések",
      "approvalClearLog": "Napló törlése",
      "approvalNoLog": "Még nem volt automatikus engedélyezés.",
      "approvalLoadFailed": "Az engedélyek betöltése nem sikerült:",
      "view.jobs": "Háttérmunkák",
      "jobsTabHint": "A panelről indított háttérfolyamatok — ugyanaz a lista, ami eddig a felső sor jelzőjében volt.",
      "jobsRunningCount": "{count} fut",
      "jobsNone": "Nincs háttérmunka.",
      "jobsNoneRunning": "Nincs futó háttérmunka — a befejezettek itt maradnak.",
      "jobsAlive": "fut",
      "jobsDone": "kész",
      "jobsStarted": "indult",
      "jobsShowOutput": "Kimenet",
      "jobsHideOutput": "Kimenet elrejtése",
      "jobsNoOutput": "(nincs kimenet)",
      "jobsLoadFailed": "A háttérmunkák betöltése nem sikerült:",
      "jobsRefresh": "Frissítés",
      "jobsSessionSection": "Beszélgetés háttérmunkái",
      "jobsSessionEmpty": "Ebben a beszélgetésben nincs háttérmunka.",
      "jobsPanelSection": "Terminál-panel futásai",
      "jobsPanelEmpty": "A panelről indított futások itt jelennek meg.",
      "jobsRecoveredNote": "újraindítás után helyreállított rekord — a folyamat már nem feltétlenül él",
      "jobsStatusRunning": "fut",
      "jobsStatusStopping": "leállítás alatt",
      "jobsStatusDone": "kész",
      "view.subagents": "Alügynökök",
      "subagentsHint": "A beszélgetés alügynökei — ugyanaz a lista, ami eddig a fejléc „N alügynök” sorában volt.",
      "subagentsCount": "{count} alügynök",
      "subagentsEmpty": "Ebben a beszélgetésben nincs alügynök.",
      "subagentsLoading": "Alügynökök betöltése…",
      "subagentsRefresh": "Frissítés",
      "subagentsOpen": "Megnyitás a beszélgetésben",
      "subagentsLoadFailed": "Az alügynökök betöltése nem sikerült:"
    };

    /** English strings for the same row. */
    var en = {
      "turns": "turns",
      "steps": "steps",
      "token": "tokens",
      "cache": "cache",
      "cost": "cost",
      "dailyAverage": "daily avg",
      "balance": "balance",
      "balanceLoading": "loading…",
      "balanceUnavailable": "unavailable",
      "balanceTitle": "Live balance from the DeepSeek account, queried on the host.",
      "balanceErrorTitle": "The host-side balance query failed: ",
      "spendPair": "DSH / Ali / OpenR",
      "spendPairTitle": "Three figures, left to right: the AVAILABLE DeepSeek balance, the Alibaba payable debt (−), the OpenRouter pay-as-you-go balance. Rounded to two decimals so the footer fits; details below. All three are the provider's synced figures — no VAT multiplier on them — while the computed costs below are GROSS (27% VAT, plus 6% on DeepSeek).",
      "spendPairOpenRouter": "OpenRouter balance: {balance} USD (purchased {total} − used {used}). Above a one-time $10 purchase the :free models allow 1,000 requests/day, below it 50.",
      "spendPairOpenRouterMissing": "OpenRouter balance: unavailable ({error}).",
      "spendPairBalance": "DeepSeek balance (granted included): {balance} {currency} — the available amount, matching the console.",
      "spendPairBalanceBreakdown": "Breakdown: topped-up {toppedUp} + granted {granted} = {total}.",
      "spendPairBill": "Alibaba invoice ({cycle}): {amount} {currency} payable.",
      "spendPairBillCycle": "Cycle closes: {close} — {daysLeft} days; the charge is due after the close.",
      "spendPairBillAvailable": "Available balance: {available} · {models} model line items.",
      "spendPairOutstanding": "Outstanding payable (becomes 0 after payment): {outstanding}.",
      "spendPairBillMissing": "Alibaba invoice: unavailable ({error}).",
      "spendPairBillHint": "The right-hand value is the spend estimated from the DSH logs.",
      "spendPairAlibaba": "Estimated from logs (gross): -{spent} (EU {eu} · Singapore {sg}, from quota {sgFree}).",
      "spendPairWindow": "In the same {days} days DeepSeek spend was {deepseek} (gross) · total {total}.",
      "usageProviderHead": "By provider ({days} days)",
      "usageProviderLine": "{label}: {cost} · {requests} requests · {tokens} tokens",
      "usageProviderFree": "{label}: free · {requests} requests · {tokens} tokens",
      "usageAlibabaSgQuota": "Singapore free quota ({model}): {used} / {quota} tokens ({percent}) — credited {free}, paid {paid}",
      "usageAlibabaNote": "Alibaba prices: EU (Frankfurt) and Singapore (International) list prices.",
      "usageTaxNote": "Gross (payable) prices: {aliVat}% Hungarian VAT on every provider, plus {dsFee}% DSH surcharge on DeepSeek — multipliers ×{dshRate} (DSH) and ×{othersRate} (Alibaba, OpenRouter). The host already applies them in the calculation.",
      "usageGrossLine": "Every amount here is GROSS (what is actually paid): {vat}% Hungarian VAT, plus {dsh}% DSH surcharge on DeepSeek (×{dshRate}); Alibaba and OpenRouter ×{othersRate}. The balance is the provider's synced figure — no VAT multiplier on it.",
      "usageAlibabaNote2": "On proxy routes (worker/auto) the log stores the route name — cost there is an approximation.",
      "usageBalanceLine": "DeepSeek balance: {balance}",
      "costTitle": "Cost: computed per request from the official price table (USD).",
      "rowTitle": "Usage and cost. The cost is an estimate from the official price table.",
      "usageTooltipHead": "Usage and cost (estimated with the official price table)",
      "usageSessionCost": "This conversation (gross): {cost}",
      "usageSessionTokens": "This conversation: {tokens} tokens",
      "usageWindowCost": "Cost ({days} days, gross): {cost}",
      "usageWindowAverage": "Daily average ({days} days, gross): {cost}/day",
      "usageActiveDays": "Active days: {days} (average {cost}/day, gross)",
      "usageWindowTokens": "Tokens ({days} days): {total} — uncached {miss}, cache hit {hit}, output {out}",
      "usageWindowRequests": "Requests: {count}",
      "usageSavingsHead": "Savings — delegated work on the free chain",
      "usageSavingsAmount": "Savings: {saved} (gross — what the paid route would have cost)",
      "usageSavingsShare": "Delegated: {delegated} / {total} requests ({share})",
      "usageSavingsDetail": "Delegated cost (gross): {cost} · baseline {model}: {baseline} · {sessions} subagent sessions",
      "usageSavingsNone": "No delegated work in this period yet",
      "usageDelegatedFree": "On the free chain: {requests} requests · {cost} · {sessions} sessions",
      "usageDelegatedPaid": "Delegated, but on the paid route: {requests} requests · {cost} (no saving)",
      "usageDelegatedModel": "{tag} {model}: {requests} requests · {cost}",
      "usageDelegatedFreeTag": "free",
      "usageDelegatedPaidTag": "paid",
      "usageDelegatedLast": "Last delegation: {when}",
      "usageLoading": "Loading the 30-day usage…",
      "usageUnavailable": "The 30-day summary is unavailable — the host half is still the old build (restart the server).",
      "usagePeakNote": "Peak hours are weekdays only, {window} Hungarian time; weekends and Chinese public holidays are always off-peak (half price).",
      "offPeak": "off-peak",
      "peak": "peak",
      "switch": "switches ",
      "today": "today ",
      "tomorrow": "tomorrow ",
      "dayAfterTomorrow": "in two days ",
      "daysLater": " days later ",
      "unknown": "?",
      "later": "later",
      "langSwitchToEnglish": "Switch to English",
      "langSwitchToHungarian": "Switch to Hungarian",
      "themeSwitchToLight": "Switch to light mode",
      "themeSwitchToDark": "Switch to dark mode",
      "gitOpen": "Git repositories and history",
      "gitTitle": "Git repositories in this workspace",
      "gitError": "Error: ",
      "gitNoRepositories": "No git repository found in this workspace.",
      "gitNoWorkspace": "No workspace selected.",
      "gitChanged": "changed: ",
      "gitUntracked": "new: ",
      "refreshPage": "Reload the interface",
      "langHungarian": "Hungarian language",
      "gitPublic": "Public",
      "gitPrivateShort": "private",
      "gitPublicShort": "public",
      "gitCommitDisabled": "Nothing to commit",
      "gitPushDisabled": "No commits to push",
      "deployNow": "Deploy (reinstall the plugin)",
      "restartRunning": "Restarting…",
      "restartStarted": "Restart started…",
      "deployRunning": "Deploying…",
      "deployRestarting": "Restarting for the deploy…",
      "deployStarted": "Deploy started…",
      "deployFailed": "The deploy did not start",
      "sshOpen": "SSH connections and keys",
      "sshTitle": "SSH setup",
      "sshDirectory": "Directory:",
      "sshConnections": "Connections",
      "sshNoConnections": "No connection in ~/.ssh/config.",
      "sshKeys": "Keys (fingerprint)",
      "sshNoKeys": "No public key in ~/.ssh.",
      "sshKnownHosts": "Known hosts:",
      "sshAgentKeys": "Keys loaded in the agent",
      "sshNoDirectory": "No ~/.ssh directory:",
      "sshConnect": "Connect",
      "sshTesting": "Connecting…",
      "sshTest": "Test",
      "sshWorking": "Working…",
      "sshDisconnect": "Disconnect",
      "sshConnectHint": "Open a live SSH session for this connection",
      "sshDisconnectHint": "Close the live SSH session",
      "sshConnected": "The session is open",
      "sshDisconnected": "The session is closed",
      "sshSessionLive": "live session",
      "sshTestOk": "The connection works",
      "sshTestHint": "Try the SSH connection (batch mode, 15 seconds)",
      "sshTestNoHostName": "This entry has no HostName, so it cannot be tested",
      "sshEditConfig": "edit config",
      "sshEditConfigHint": "Open ~/.ssh/config in the built-in editor",
      "sshEditorTitle": "Edit the SSH config",
      "sshEditorHint": "A backup of the file is written before saving.",
      "sshEditorClose": "Close",
      "sshSaving": "Saving…",
      "cmdOpen": "Terminal and run commands",
      "cmdTitle": "Terminals",
      "cmdGuideDescription": "Run commands in the workspace without an external terminal window",
      "cmdQuickRun": "Run the quick command in a new terminal",
      "cmdQuickRemove": "Remove the quick command",
      "cmdQuickHint": "Save a command with the 💾 button and it becomes one click next time.",
      "cmdPlaceholderHint": "A multi-line command is fine: Enter runs it, Shift+Enter opens a new line, Ctrl+Enter saves the whole block as a quick command.",
      "cmdNewTerminalHint": "Start a new empty terminal at the workspace root",
      "cmdRunHint": "Start a new terminal with this command",
      "cmdSaveHint": "Save the command as a quick command (the 💾 button)",
      "cmdRunsHint": "Refresh the state of the running terminals",
      "cmdClearHint": "Remove the finished terminals from the panel",
      "cmdNoRunnables": "No saved quick command. Type one below and save it with the 💾 button.",
      "cmdPlaceholder": "Command (Enter = run, Ctrl+Enter = save as button)",
      "cmdRun": "Run",
      "cmdSave": "Save as button",
      "cmdStop": "Stop",
      "cmdRunning": "Running…",
      "cmdTerminals": "terminals",
      "cmdRunningShort": "running",
      "cmdNoTerminals": "No terminal yet. Start one with the buttons above or the command line.",
      "cmdNewTerminal": "Start a new terminal",
      "cmdSelectTerminal": "Make this the selected terminal",
      "cmdCloseTerminal": "Close the terminal (stops a running command)",
      "cmdZoomIn": "Expand to full width",
      "cmdZoomOut": "Back to the grid",
      "cmdSearchPlaceholder": "Filter the output…",
      "cmdSearchHint": "Filter the output to the searched text",
      "cmdNoMatch": "(no matching line)",
      "cmdExited": "Exited:",
      "cmdLines": "lines",
      "cmdDirectoryHint": "Working directory of this terminal:",
      "cmdRunsIn": "Commands run in this directory:",
      "cmdRunsInUnknown": "No known working directory for this view.",
      "cmdStopTree": "Stop — the whole process tree (the shell and what it started)",
      "cmdInterrupt": "Send Ctrl+C: interrupts the running command (the process tree is stopped if it refuses)",
      "cmdInterruptShort": "Interrupt (Ctrl+C)",
      "cmdInterrupting": "interrupting…",
      "cmdInterruptForceKilled": "The process did not answer Ctrl+C, so the whole process tree was stopped.",
      "cmdInterruptShortcut": "Ctrl+C = interrupt, Esc = clear line, Ctrl+D = end of input",
      "cmdFollowTail": "Follow",
      "cmdFollowTailHint": "Follow the end of the output. Scrolling up turns it off; this button turns it back on and jumps to the last line.",
      "cmdResizeHint": "Drag with the mouse to change the terminal's height (double click: back to the default)",
      "cmdFontFace": "Typeface",
      "cmdFontSize": "Font size",
      "cmdHiddenLines": "earlier lines hidden:",
      "cmdSecretPlaceholder": "Secret input (what you type is hidden)",
      "cmdSecretHint": "This output may be asking for a password or another secret, so the field hides what you type — the way a terminal does. The 🙈/👁 button reveals it for this one answer.",
      "cmdEchoShow": "Reveal the input",
      "cmdEchoShowHint": "Reveal the password for this one prompt (the next prompt is masked again)",
      "cmdEchoHide": "Hide the input",
      "cmdEchoHideHint": "Hide what is typed (this is the safe choice for a password)",
      "cmdStdinPlaceholder": "Input for the running command (Enter sends)",
      "cmdStdinHint": "Input for the running command: what you type is visible, like in a terminal. Enter sends, Ctrl+C interrupts.",
      "cmdStdinSend": "Send",
      "cmdStdinSendHint": "Send the line to the process input",
      "restartHarness": "Restart the Harness (fresh sign-in token)",
      "gitCommit": "Commit",
      "gitPush": "Push",
      "gitRelease": "Release",
      "gitReleaseHint": "Release: version bump + commit + tag + push + GitHub Release. Runs tools\\release.ps1 without asking (patch bump). From a shell: tools\\release.cmd",
      "gitReleasing": "Release starting…",
      "gitReleaseRunning": "Release running — the result appears here",
      "gitReleaseDone": "Done: {tag} — {url}",
      "gitReleaseFailed": "The release failed: {error} (details: state\\release-log.txt)",
      "gitReleaseTimeout": "No release status after 10 minutes — check the log: state\\release-log.txt",
      "gitReleaseIdle": "No release status (no release has run in this session).",
      "gitReleaseStale": "The release process stopped without reporting a result — check the log: state\\release-log.txt",
      "gitReleaseBusy": "A release is running — the button stays disabled until a release can be started again",
      "gitReleaseBusyShort": "Release running…",
      "gitReleaseTagged": "Released",
      "gitReleaseAlready": "The latest commit is already released: {tag}. A new release needs a NEW commit — that is why the button is disabled.",
      "gitReleasePending": "{n} commit(s) unreleased since {last}",
      "gitFtp": "FTP deploy",
      "gitFtpSetup": "FTP setup",
      "gitFtpHint": "FTP deploy: uploads the changes of this workspace to the host with its FTP profile (after a preview). Details in the FTP tab.",
      "gitFtpSetupHint": "No FTP profile for this workspace yet — click to open the FTP tab and add one.",
      "gitFtpChecking": "FTP: preview…",
      "gitFtpRunning": "FTP deploy running…",
      "gitFtpDone": "FTP done: {uploaded} uploaded, {deleted} deleted, {size}.",
      "gitFtpNothing": "FTP: nothing to upload — everything is up to date.",
      "gitFtpNeedBaseline": "FTP: no baseline — set it in the FTP tab first (current state = already deployed).",
      "gitFtpConfirmLarge": "FTP: {n} files ({size}) — click again to upload.",
      "gitFtpFailed": "FTP error: {error}",
      "gitFtpIdle": "FTP: no running action.",
      "gitFtpTimeout": "FTP: no status after 20 minutes — check the log in the FTP tab.",
      "commonLoading": "Loading…",
      "gitFtpBlockTitle": "FTP deploy — selected profile",
      "gitFtpRefreshPreview": "Preview",
      "gitFtpPreviewError": "The preview did not arrive: {error}",
      "gitFtpNeedBaselineShort": "This profile has no baseline yet — first mark the current state as ALREADY deployed.",
      "gitFtpSetBaseline": "The current git state is already deployed",
      "gitFtpBaselineDone": "Baseline set: {sha}",
      "gitFtpUploadCount": "{n} file(s) to upload",
      "gitFtpDeleteCount": "{n} to delete",
      "gitFtpSizeCount": "{size}",
      "gitFtpBlockedCount": "{n} blocked file(s) (deny list)",
      "gitFtpUploadLabel": "upload",
      "gitFtpDeleteLabel": "delete",
      "gitFtpMoreFiles": "… +{n} more file(s)",
      "gitCommitPlaceholder": "Commit message (empty = automatic)",
      "gitAheadBehindHint": "↑ = how many commits are waiting to be pushed (Push), ↓ = how many commits exist on the remote branch that you do not have yet. These count commits, not files.",
      "gitCommitFiles": "to commit:",
      "gitChangedHint": "A commit takes EVERY change in the workspace (git add -A): the number above is how many files go into the commit.",
      "gitCommitLangToggle": "The commit message is written in {lang} in THIS workspace (the setting is per workspace). Click to switch.",
      "gitStatusTooltip": "↑ commits waiting to be pushed\n↓ commits on the remote branch\n\nThese are commit counts, not file counts. The \"to commit\" number shows how many files go into the next commit.",
      // ── nested repositories (2026-11-29) ───────────────────────────────
      // A long explanation never takes space in the panel: the badge carries it
      // as a tooltip (`title`). User rule, 2026-11-29.
      "gitMainRepoBadge": "this workspace's repo",
      "gitMainRepoHint": "The Commit / Push / FTP deploy / Release buttons belong to THIS repository (the workspace root).",
      "gitNestedBadge": "nested repo",
      "gitNestedExplain": "A separate git repository inside the workspace — NOT the workspace's own repo, so the buttons above do not act on it. Its branch and commits show that repository's own state (not a deploy record).",
      "gitNestedOrigin": "origin: {origin}",
      "gitNestedShallow": "shallow clone (state at clone time)",
      "gitNestedGitlinkNote": "recorded by the main repo as a commit (gitlink)",
      "gitNestedIgnoredNote": "excluded by the main repo (gitignore): a vendored dependency",
      "gitNestedOwn": "a separate tool inside the workspace",
      "gitFtpBlockHint": "This block is the UPLOAD state (profile + preview), not the repositories' commit list — the rows above are git commits.",
      "gitFtpLastDeploy": "last upload: {sha}",
      "gitFtpNoDeploy": "no upload yet",
      "gitHostOldHintShort": "The host is still the old build — the new commit naming goes live after a restart.",
      "gitHostOldHint": "The host is still the OLD build: the automatic commit message uses the old, generic folder labels. The new naming (document titles) goes live on the next Harness start — ⚙ → \"Restart the Harness\". A new conversation is NOT enough: the host code is loaded when the Harness starts.",
      "langEnglish": "English language",
      "ghTitle": "GitHub",
      "ghNotInstalled": "The GitHub CLI (gh) is not installed on this machine.",
      "ghLogin": "Sign in to GitHub",
      "ghLoggedIn": "Signed in",
      "ghNotLoggedIn": "Not signed in",
      "ghLoginHint": "The gh CLI opens a browser page for sign-in; approve it there.",
      "ghPickRepo": "Pick a repository for this workspace",
      "ghCreateRepo": "Create a new repository",
      "ghRepoName": "Repository name",
      "ghPrivate": "Private",
      "ghCreate": "Create and push",
      "ghConnect": "Connect",
      "ghWorking": "Working…",
      "ghDone": "Done",
      "ghCreating": "Creating repository…",
      "gitPushing": "Pushing…",
      "gitCommitting": "Committing…",
      "ghRefresh": "Refresh GitHub data",
      "approvalWaitTitle": "Waiting for approval",
      "approvalHeadline": "Tool {tool} requests privileged execution",
      "approvalHeadlineEscalation": "Tool {tool} requests wider access",
      "approvalTypeLine": "Access type: {type}",
      "approvalReasonLine": "Reason: {reason}",
      "approvalCommandLine": "The command to approve:",
      "approvalReject": "Reject",
      "approvalRejectHint": "The operation does not run",
      "approvalAllowOnce": "Allow once",
      "approvalAllowOnceHint": "Allows this one occurrence only",
      "approvalRememberTool": "Always: {tool}",
      "approvalRememberToolHint": "Never asks again when tool {tool} requests this access type",
      "approvalRememberAll": "Always: every tool",
      "approvalRememberAllHint": "Never asks again when any tool requests this access type",
      "approvalRememberSession": "This session",
      "approvalRememberSessionHint": "Allows this access type for the rest of THIS conversation, without asking again. It is not written to the approval store, so it is gone when the Harness restarts (and when the conversation ends).",
      "approvalRememberDir": "Folder: {name}",
      "approvalRememberDirHint": "Never asks again when tool {tool} requests this access type inside this folder: {path}",
      "approvalRememberFile": "File: {name}",
      "approvalRememberFileHint": "Never asks again when tool {tool} touches exactly this file: {path}",
      "approvalPathLine": "Affected path: {path}",
      "approvalPathUnavailable": "No path can be read from this call, so only a session, tool-wide or every-tool approval can be given.",
      "approvalRememberHint": "An “Always” button stores this approval type and will not ask again. “This session” only lasts for this conversation, the folder/file buttons only for that location. All of them can be revoked behind the 🛡 button.",
      "approvalRemembering": "Remembering…",
      "approvalRemembered": "Remembered",
      "approvalWriteFailed": "The operation failed:",
      "approvalPermissionsOpen": "Permissions (remembered approvals)",
      "approvalPermissionsTitle": "Remembered approvals",
      "approvalPermissionsHint": "For the access types listed here the Harness no longer asks: the server allows the request automatically. The ones marked “session” only last until the conversation ends (or the Harness restarts); a folder/file scope only covers that location. After a revoke it asks again.",
      "approvalNoRules": "No remembered approval yet. The “This session” or “Always” button on the yellow approval card adds one.",
      "approvalRuleEveryTool": "valid for every tool",
      "approvalRuleTools": "only for these tools: {tools}",
      "approvalRuleSession": "session — only until this conversation ends, lost on restart",
      "approvalRulePathDir": "folder: {path}",
      "approvalRulePathFile": "file: {path}",
      "approvalRuleUsed": "applied: {count}×",
      "approvalRuleCreated": "created: {date}",
      "approvalRevoke": "Revoke",
      "approvalRefresh": "Refresh",
      "approvalClearAll": "Clear all",
      "approvalClearAllHint": "Delete every remembered approval (every request will ask again)",
      "approvalLogTitle": "Automatic allowances",
      "approvalClearLog": "Clear log",
      "approvalNoLog": "No automatic allowance yet.",
      "approvalLoadFailed": "Loading the approvals failed:",
      "view.jobs": "Background jobs",
      "jobsTabHint": "Background processes started from the panel — the same list the top-row indicator used to show.",
      "jobsRunningCount": "{count} running",
      "jobsNone": "No background job.",
      "jobsNoneRunning": "Nothing is running — finished jobs stay here.",
      "jobsAlive": "running",
      "jobsDone": "done",
      "jobsStarted": "started",
      "jobsShowOutput": "Output",
      "jobsHideOutput": "Hide output",
      "jobsNoOutput": "(no output)",
      "jobsLoadFailed": "Loading the background jobs failed:",
      "jobsRefresh": "Refresh",
      "jobsSessionSection": "Conversation background jobs",
      "jobsSessionEmpty": "This conversation has no background job.",
      "jobsPanelSection": "Terminal panel runs",
      "jobsPanelEmpty": "Runs started from the panel appear here.",
      "jobsRecoveredNote": "record recovered after a restart — the process need not be alive any more",
      "jobsStatusRunning": "running",
      "jobsStatusStopping": "stopping",
      "jobsStatusDone": "done",
      "view.subagents": "Subagents",
      "subagentsHint": "This conversation's subagents — the same list the header's “N subagents” row used to show.",
      "subagentsCount": "{count} subagents",
      "subagentsEmpty": "This conversation has no subagent.",
      "subagentsLoading": "Loading subagents…",
      "subagentsRefresh": "Refresh",
      "subagentsOpen": "Open in the conversation",
      "subagentsLoadFailed": "Loading the subagents failed:"
    };

    /**
     * The price table lives on the HOST now (`MODEL_PRICES` in the host half).
     *
     * A correct cost needs the model that served each request and the rate in
     * force at that instant (peak is double, and the peak windows are UTC
     * weekday hours). The browser only sees one session's aggregate tokens, so
     * every figure it could compute was a guess — that guess is what the row
     * used to show as "költség" and "napi átlag".
     */

    /** Where the host half publishes the balance. */
    var BALANCE_ROUTE = "/ui-extras/balance";
    /** Where the host half publishes the Alibaba BSS bill (RAM AccessKey). */
    var ALIBABA_ROUTE = "/ui-extras/alibaba";
var OPENROUTER_ROUTE = "/ui-extras/openrouter";

    /** Where the host half publishes the 30-day token and cost usage. */
    var USAGE_ROUTE = "/ui-extras/usage";

    /** How many days the usage statistic covers. */
    var USAGE_DAYS = 30;

    /**
     * DeepSeek's rate windows, from the official pricing page: the PEAK rate
     * applies on a NON-HOLIDAY WEEKDAY between 01:00-04:00 and 06:00-10:00 UTC.
     * Everything else — the whole weekend, and every Chinese public holiday — is
     * off-peak at half the peak rate. (The provider says so explicitly: weekends
     * with adjusted working days and Chinese public holidays are all billed at
     * off-peak rates.)
     *
     * The windows are anchored to UTC and shown in Hungarian local time; the
     * local hours move with daylight saving, so they are computed, never typed
     * in. The earlier schedule modelled the retired "daily 16:30-00:30"
     * discount, which made both the pill and every price estimate wrong.
     */
    var PEAK_WINDOWS_UTC = [[1, 4], [6, 10]];

    /** Beijing offset from UTC in minutes; the holiday calendar is Chinese. */
    var BEIJING_OFFSET_MINUTES = 8 * 60;

    /**
     * Chinese public holidays as BEIJING dates — the same table as the host
     * half's (`CHINESE_HOLIDAYS` in lib/index.js), which owns the actual
     * pricing. This copy only drives the row's peak/off-peak pill, and
     * `tools/check-plugin.mjs` compares the two so they cannot drift apart.
     *
     * Source: State Council notice for 2026, Guo Ban Fa Ming Dian [2025] No. 7
     * (New Year 1/1-3, Spring Festival 2/15-23, Qingming 4/4-6, Labor Day
     * 5/1-5, Dragon Boat 6/19-21, Mid-Autumn 9/25-27, National Day 10/1-7).
     * Refresh when the next year's notice appears.
     */
    var CHINESE_HOLIDAYS = (function () {
      var days = {};
      var spread = function (year, month, from, to) {
        for (var day = from; day <= to; day += 1) {
          days[year + "-" + (month < 10 ? "0" : "") + month + "-" + (day < 10 ? "0" : "") + day] = true;
        }
      };
      spread(2026, 1, 1, 3);
      spread(2026, 2, 15, 23);
      spread(2026, 4, 4, 6);
      spread(2026, 5, 1, 5);
      spread(2026, 6, 19, 21);
      spread(2026, 9, 25, 27);
      spread(2026, 10, 1, 7);
      return days;
    })();

    /** The Beijing calendar date of an instant, `YYYY-MM-DD`. */
    function beijingDay(date) {
      return new Date(date.getTime() + BEIJING_OFFSET_MINUTES * 60000).toISOString().slice(0, 10);
    }

    /** Whether an instant falls on a Chinese public holiday (Beijing date). */
    function isChineseHoliday(date) {
      return CHINESE_HOLIDAYS[beijingDay(date)] === true;
    }

    var HUNGARIAN_TIME_ZONE = "Europe/Budapest";

    /** How often the strip re-reads the balance and the usage (host-cached). */
    var BALANCE_REFRESH_MILLISECONDS = 60000;

    /** One minute in milliseconds; the peak/off-peak scan works in minutes. */
    var DAY_MINUTES = 24 * 60;

    /**
     * The instants at which the peak/off-peak state can change, as UTC hours of
     * a day: the window edges, plus midnight.
     *
     * The state is a function of the weekday, the holiday calendar and the
     * window the hour falls in, so it can ONLY flip where one of those inputs
     * changes: at a window edge (01:00, 04:00, 06:00, 10:00 UTC) or where the
     * calendar day changes. Probing edges instead of every minute is what makes
     * a long horizon affordable — see {@link nextSwitch}.
     */
    var PEAK_EDGE_HOURS_UTC = (function () {
      var hours = [0];
      PEAK_WINDOWS_UTC.forEach(function (window) { hours.push(window[0], window[1]); });
      return hours.sort(function (a, b) { return a - b; });
    })();

    /**
     * How far ahead the next switch is looked for.
     *
     * A Chinese holiday block is longer than a weekend: National Day is seven
     * days (10/01-10/07) and Spring Festival nine (02/15-02/23), so an off-peak
     * stretch can last that long plus the weekend around it. The previous
     * three-day scan therefore found nothing during National Day and the row
     * printed "váltás ?" for a week — a question mark is never a good answer for
     * something that is known. Forty days covers every holiday block in the
     * table with room to spare.
     */
    var SWITCH_SCAN_DAYS = 40;

    /**
     * Whether an instant is billed at the PEAK rate: a non-holiday weekday
     * inside one of the UTC windows. Weekends and Chinese public holidays are
     * always off-peak. The cost itself is computed on the HOST (per request,
     * with the model and the rate that applied then); this predicate only drives
     * the row's peak/off-peak pill.
     */
    function isPeakRate(date) {
      var weekday = date.getUTCDay();                  // 0 = Sunday, 6 = Saturday
      if (weekday === 0 || weekday === 6) return false; // the weekend is off-peak
      if (isChineseHoliday(date)) return false;         // holidays are off-peak
      var hour = date.getUTCHours();
      for (var i = 0; i < PEAK_WINDOWS_UTC.length; i++) {
        var window = PEAK_WINDOWS_UTC[i];
        if (hour >= window[0] && hour < window[1]) return true;
      }
      return false;
    }

    function isOffPeak(date) {
      return !isPeakRate(date);
    }

    /** Budapest's UTC offset in minutes at one instant (+60 CET / +120 CEST). */
    function budapestOffsetMinutes(date) {
      try {
        var parts = new Intl.DateTimeFormat("en-US", {
          timeZone: HUNGARIAN_TIME_ZONE, hour12: false,
          year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", second: "2-digit"
        }).formatToParts(date);
        var fields = {};
        parts.forEach(function (part) { fields[part.type] = part.value; });
        var local = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day),
          Number(fields.hour) % 24, Number(fields.minute), Number(fields.second));
        return Math.round((local - date.getTime()) / 60000);
      } catch (error) {
        return 60;
      }
    }

    /** `HH:MM` for a minute-of-day count, wrapped into one day. */
    function hhmm(minutes) {
      var wrapped = ((minutes % 1440) + 1440) % 1440;
      var hour = Math.floor(wrapped / 60);
      var minute = wrapped % 60;
      return (hour < 10 ? "0" : "") + hour + ":" + (minute < 10 ? "0" : "") + minute;
    }

    /**
     * The peak windows in HUNGARIAN local time for one instant.
     *
     * Everything this plugin shows is local time: "váltás holnap 03:00" is
     * Budapest time, so the window that explains it must be local too. The
     * underlying anchor is UTC, which is why the local hours shift by an hour
     * when daylight saving changes — hence computing them instead of typing
     * them in.
     */
    function peakWindowsLocalText(date) {
      var offset = budapestOffsetMinutes(date);
      return PEAK_WINDOWS_UTC.map(function (window) {
        return hhmm(window[0] * 60 + offset) + "–" + hhmm(window[1] * 60 + offset);
      }).join(" és ");
    }

    /**
     * When the current peak/off-peak state next flips.
     *
     * Only the instants where a flip is possible are probed (window edges and
     * UTC midnights, {@link PEAK_EDGE_HOURS_UTC}) instead of stepping minute by
     * minute: a whole month costs a few hundred predicate calls this way, while
     * minute-stepping three days already cost thousands and still stopped before
     * the end of National Day.
     *
     * Returns `null` only when no switch exists inside the horizon — which the
     * callers must not render as "?" but as "later".
     */
    function nextSwitch(date) {
      var start = isOffPeak(date);
      var midnight = new Date(date.getTime());
      midnight.setUTCHours(0, 0, 0, 0);
      for (var day = 0; day <= SWITCH_SCAN_DAYS; day++) {
        for (var i = 0; i < PEAK_EDGE_HOURS_UTC.length; i++) {
          var probe = new Date(midnight.getTime() + day * DAY_MINUTES * 60000 + PEAK_EDGE_HOURS_UTC[i] * 3600000);
          if (probe.getTime() <= date.getTime()) continue;
          if (isOffPeak(probe) !== start) return probe;
        }
      }
      return null;
    }

    /** Budapest calendar day of an instant (for "ma / holnap / holnapután"). */
    function hungarianDayKey(date) {
      try {
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: HUNGARIAN_TIME_ZONE,
          year: "numeric", month: "2-digit", day: "2-digit"
        }).format(date);
      } catch (e) {
        return String(date.getFullYear()) + "-" + String(date.getMonth() + 1) + "-" + String(date.getDate());
      }
    }

    /** Hungarian wall-clock time of an instant, always Europe/Budapest. */
    function hungarianTime(date) {
      if (!date) return "?";
      try {
        return new Intl.DateTimeFormat("hu-HU", {
          timeZone: HUNGARIAN_TIME_ZONE,
          hour: "2-digit", minute: "2-digit", hour12: false
        }).format(date);
      } catch (e) {
        return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
      }
    }

    /**
     * Full date and time of a commit, always Europe/Budapest, in the Hungarian
     * order: `2026. 09. 26. 18:34`.
     *
     * A date alone cannot tell two commits of the same day apart, which is
     * exactly when the list matters most. The value arrives as an ISO string
     * from `git log --date=iso-strict`.
     */
    function formatCommitStamp(value) {
      if (!value) return "";
      var date = value instanceof Date ? value : new Date(value);
      if (isNaN(date.getTime())) return String(value);
      try {
        return new Intl.DateTimeFormat("hu-HU", {
          timeZone: HUNGARIAN_TIME_ZONE,
          year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hour12: false
        }).format(date);
      } catch (e) {
        return String(date.getFullYear()) + ". " + String(date.getMonth() + 1).padStart(2, "0") + ". " +
          String(date.getDate()).padStart(2, "0") + ". " + hungarianTime(date);
      }
    }

    /** Day prefix for a target instant, relative to now, through the locale. */
    function dayWord(target, now, t) {      if (!target) return "";
      var b = hungarianDayKey(target);
      if (b === hungarianDayKey(now)) return t("today");
      if (b === hungarianDayKey(new Date(now.getTime() + 86400000))) return t("tomorrow");
      if (b === hungarianDayKey(new Date(now.getTime() + 2 * 86400000))) return t("dayAfterTomorrow");
      for (var i = 3; i <= 10; i++) {
        if (b === hungarianDayKey(new Date(now.getTime() + i * 86400000))) return i + t("daysLater");
      }
      return "";
    }

    function formatCount(value) {
      if (typeof value !== "number" || !isFinite(value)) return "0";
      if (value >= 1000000) return (value / 1000000).toFixed(1) + "M";
      if (value >= 1000) return (value / 1000).toFixed(1) + "k";
      return String(Math.round(value));
    }

    /** Currency symbol for the balance answer. */
    function currencySymbol(code) {
      if (code === "USD") return "$";
      if (code === "EUR") return "€";
      if (code === "HUF") return "Ft";
      if (code === "CNY" || code === "RMB") return "¥";
      return (code || "") + " ";
    }

    function formatMoney(raw, code) {
      // `Number(null)` is 0: a missing figure must read as "no figure", never as
      // a real zero balance.
      if (raw === null || raw === undefined || raw === "") return null;
      var value = Number(raw);
      if (!isFinite(value)) return null;
      return currencySymbol(code) + value.toFixed(2);
    }

    /**
     * A DeepSeek-egyenleg három mezője számként (`null`, ha nincs).
     *
     * Az API `total_balance`-e a feltöltött ÉS a jóváírt (grátisz) rész összege
     * — a webes konzol is ezt az elérhető összeget mutatja. A lábléc ezért a
     * `total`-t jeleníti meg (`shown`); a bontás (feltöltött / grátisz) a
     * tooltipben marad. Ha egy régebbi host nem ad `total`-t, a két részből
     * számoljuk, és csak akkor esünk vissza a feltöltött részre, ha a `total`
     * tényleg nem áll elő.
     */
    function balanceFigures(state) {
      var data = state && state.status === "ready" && state.data ? state.data : null;
      if (data === null) return { total: null, granted: null, toppedUp: null, shown: null };
      var figure = function (raw) {
        if (raw === null || raw === undefined || raw === "") return null;
        var value = Number(raw);
        return isFinite(value) ? value : null;
      };
      var granted = figure(data.granted);
      var toppedUp = figure(data.toppedUp);
      var total = figure(data.total);
      if (total === null && granted !== null && toppedUp !== null) total = granted + toppedUp;
      return {
        total: total,
        granted: granted,
        toppedUp: toppedUp,
        // A pill ezt az értéket mutatja: a TELJES egyenleg, benne a grátisszal.
        shown: total !== null ? total : toppedUp
      };
    }

    /**
     * Bruttó (fizetendő) szorzók tartaléka, ha a host fél még a régi buildet
     * futtatja (nincs `pricing.gross` a válaszban). Ugyanazok a számok, mint a
     * host ártáblájában: 27% magyar áfa + 6% DSH-pótdíj = ×1,3462; Alibaba és
     * OpenRouter ×1,27; az ingyenes lánc ×1.
     */
    var GROSS_FALLBACK = { vat: 1.27, dsh: 1.3462 };

    /**
     * Egy MODELL bruttó szorzója — a host `grossFamily`-jével azonos sorrend:
     * openrouter ×1,27, alibaba/qwen ×1,27, minden más (DeepSeek és az
     * ismeretlen, mert az a Flash ár-soron megy) ×1,3462.
     *
     * MIÉRT a kliensben is (2026-11-20, felhasználói jelzés): a host-oldali
     * áfázás csak a következő harness-indításnál él, addig a lábléc a
     * modell-bontásból (`perModel`, `delegated.models`) számol.
     */
    function grossRateOfModelName(model, rates) {
      var table = rates && typeof rates === "object" ? rates : GROSS_FALLBACK;
      var lower = String(model ?? "").toLowerCase();
      if (lower.indexOf("openrouter") !== -1) return table.vat;
      if (lower.indexOf("alibaba") !== -1 || lower.indexOf("qwen") !== -1) return table.vat;
      return table.dsh;
    }

    /**
     * Bruttó összeg egy modell-bontásból: a nettó ÉS a bruttó is kijön, a
     * szorzó pedig a bontás arányából (`factor`), amivel a nem bontott
     * rész-összegek (session, cache) átszámolhatók.
     *
     * @param models - `[{ model, <field> }]` (a host válaszának bontása)
     * @param field - a nettó összeg mezője (`costUsd` / `baselineUsd`)
     * @param options - `{ basis: "gross"|"net", rates: {vat, dsh} }` — ha a host
     *   MÁR bruttót ad (`basis: "gross"`), NEM szorzunk (kétszeres áfa lenne).
     * @returns `{net, gross, factor}` vagy `null`, ha nincs mit számolni.
     */
    function grossFromModels(models, field, options) {
      var list = Array.isArray(models) ? models : [];
      var opts = options && typeof options === "object" ? options : {};
      var grossBasis = opts.basis === "gross";
      var rates = opts.rates && typeof opts.rates === "object" ? opts.rates : GROSS_FALLBACK;
      var net = 0;
      var gross = 0;
      for (var i = 0; i < list.length; i++) {
        var entry = list[i];
        var cost = entry !== null && typeof entry === "object" && typeof entry[field] === "number" ? entry[field] : 0;
        if (!(cost > 0)) continue;
        net += cost;
        gross += grossBasis ? cost : cost * grossRateOfModelName(entry.model, rates);
      }
      if (!(net > 0) || !(gross > 0)) return null;
      return { net: net, gross: gross, factor: gross / net };
    }

    /** USD to four decimals, the shape the usage tooltip shows costs in. */
    function formatUsd(value) {
      var amount = Number(value);
      if (!isFinite(amount)) return "n/a";
      return "$" + amount.toFixed(4);
    }

    /** Ket tizedes: a lablec-pill szuk helyere (2026-10-26, felhasznaloi keres). */
    function formatUsd2(value) {
      var amount = Number(value);
      if (!isFinite(amount)) return "n/a";
      return "$" + amount.toFixed(2);
    }

    function totalTokensOf(usage) {
      return (usage.uncachedInputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.outputTokens || 0);
    }

    function cacheHitPercent(usage) {
      var billed = (usage.uncachedInputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0);
      if (billed <= 0) return null;
      return Math.round(((usage.cacheReadTokens || 0) / billed) * 100);
    }

    // ------------------------------------------------------ conversation phase

    /**
     * The conversation's own phase: `settling | hero | active`.
     *
     * In a brand-new ("blank") session the framework HIDES the session header and
     * gives the composer bar the `hero` variant. Both slots this plugin normally
     * fills disappear with it — `conversation.session.header.utilities` is not
     * rendered at all, and `conversation.composer.dock` only exists for the
     * `composer` variant — so the corner controls and the statistics row used to
     * be missing until the first message was sent.
     *
     * Reading the phase is what lets the plugin serve the same content from
     * `conversation.input.dock`, which exists in BOTH phases, without rendering
     * it twice once the session turns active.
     *
     * The value is read from the conversation ROOT: the scroll body
     * (`[data-conversation-scroll]`) is inside it and `closest()` walks up to
     * exactly that element. The composer carries a `data-phase` attribute of its
     * own, but it speaks a different vocabulary (input state), so it must never
     * be mistaken for this one — hence the anchor rather than a bare query.
     */
    function readConversationPhase() {
      try {
        var anchor = document.querySelector("[data-conversation-scroll]");
        var node = anchor === null || anchor === undefined ? null : anchor.closest("[data-phase]");
        if (node !== null && node !== undefined) {
          var value = node.getAttribute("data-phase");
          if (typeof value === "string" && value !== "") return value;
        }
        // Without the anchor, accept only the conversation vocabulary.
        var candidates = document.querySelectorAll("[data-phase]");
        for (var i = 0; i < candidates.length; i++) {
          var candidate = candidates[i].getAttribute("data-phase");
          if (candidate === "hero" || candidate === "active" || candidate === "settling") return candidate;
        }
      } catch (error) {
        // No document yet: the caller treats an unknown phase as "not hero".
      }
      return null;
    }

    /**
     * The live conversation phase, re-read whenever the framework publishes a
     * new one (the attribute changes in place when the first message lands).
     */
    function useConversationPhase() {
      var state = react.useState(readConversationPhase);
      var phase = state[0];
      var setPhase = state[1];
      react.useEffect(function () {
        try {
          var observer = new MutationObserver(function () { setPhase(readConversationPhase()); });
          observer.observe(document.body, { attributes: true, attributeFilter: ["data-phase"], subtree: true });
          setPhase(readConversationPhase());
          return function () { observer.disconnect(); };
        } catch (error) {
          return undefined;
        }
      }, []);
      return phase;
    }

    /**
     * Whether one copy of a plugin view belongs on screen in this phase.
     *
     * `heroVariant` marks the copy registered in `conversation.input.dock`: it
     * serves the blank/hero phase only, while the regular copy (header
     * utilities, composer dock) serves every other phase. An unknown phase keeps
     * the regular copy — the state before this existed — and never makes the
     * hero copy appear on top of it.
     */
    function phaseServesView(heroVariant, phase) {
      return heroVariant === true ? phase === "hero" : phase !== "hero";
    }

    /**
     * Auto-modell cél-overlay PANELENKÉNT (2026-10-22).
     *
     * MIÉRT PANELENKÉNT: a DSH a modell-listában egyetlen GLOBÁLIS "Auto" sort
     * lát (a proxy `settings.yaml`-ba írt címkéje is globális volt, ezért a
     * három panel ugyanazt mutatta). A tényleges cél viszont session-önként
     * más lehet. A host (`/ui-extras/auto-target?session=<id>`) a
     * `llm/stream` waterfallon feljegyzett első-felhasználói-üzenet hash-ből
     * kérdezi le a proxy `/healthz`-ét, ezért minden panel a SAJÁT sessionje
     * id-ját küldi be.
     *
     * A címke csak akkor íródik felül, ha a picker tényleg az "Auto" sort
     * mutatja — egy konkrét modell kiválasztását nem bántjuk.
     *
     * Polling: 5 s. A MutationObserver rAF-ra ütemezve patchel, hogy a
     * streamelés token-mutációi ne futtassanak DOM-keresést minden tokenre.
     */
    function startAutoTargetOverlay(ctx) {
      try {
        /** Az EBBEN a panelben érvényes Auto-cél (null = nincs / nem tudjuk). */
        var desired = null;
        /** Melyik session-höz tartozik a `desired` (session-váltáskor eldobjuk). */
        var desiredSession = null;
        var observer = null;
        var timer = null;
        var scheduled = false;

        /** Az aktuális session id ebben a panelben (minden panel saját kliens). */
        function sessionIdNow() {
          try {
            var sessions = ctx && ctx.sessions;
            var snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === "function"
              ? sessions.list.getSnapshot()
              : null;
            if (snapshot === null || snapshot === undefined) return null;
            var id = snapshot.current;
            if (id === undefined || id === null) id = snapshot.selectedId;
            if (id === undefined || id === null) {
              var selected = snapshot.selected;
              id = typeof selected === "string" ? selected : (selected && selected.id);
            }
            return id === undefined || id === null ? null : String(id);
          } catch (error) {
            return null;
          }
        }

        /**
         * A panel model-picker gombja (csak ha az "Auto" sort mutatja).
         *
         * A LÁTHATÓ szöveget nézzük, nem a title attribútumot: a DSH a
         * kiválasztott modell nevét a trigger szövegébe teszi, a title/aria
         * pedig a teljes "Modell választása, jelenlegi: …" mondat (lokalizálva).
         * A régi overlay ezért (title.startsWith('Auto')) soha nem talált
         * gombot magyar felületen — a címke a globális settings.yaml érték
         * maradt.
         */
        function findPicker() {
          if (typeof document === "undefined") return null;
          var buttons = document.querySelectorAll('button[aria-haspopup="menu"]');
          for (var i = 0; i < buttons.length; i++) {
            var button = buttons[i];
            var text = (button.textContent || "").replace(/^\s+/, "");
            var title = button.getAttribute("title") || "";
            if (text.indexOf("Auto") !== 0 && title.indexOf("Auto") !== 0) continue;
            var span = button.querySelector('span:not([class*="Icon"]):not([class*="icon"]):not([class*="iconData"])');
            if (span === null) {
              for (var j = 0; j < button.children.length; j++) {
                if (button.children[j].nodeName === "SPAN") { span = button.children[j]; break; }
              }
            }
            if (span === null) continue;
            return { button: button, span: span };
          }
          return null;
        }

        /** A picker szövegének beállítása: "Auto" vagy "Auto → <cél>". */
        function patchLabel() {
          if (typeof document === "undefined") return;
          var picker = findPicker();
          if (picker === null) return;
          var button = picker.button;
          var span = picker.span;
          var base = span.__dshAutoBase;
          if (typeof base !== "string") {
            base = span.textContent || "Auto";
            // Egy korábbi patchelés nyomára ne építsünk.
            if (base.indexOf("Auto → ") === 0) base = "Auto";
            span.__dshAutoBase = base;
          }
          var next = desired === null ? base : "Auto → " + desired;
          if (span.textContent !== next) span.textContent = next;
          // A title-t CSAK akkor írjuk, ha az maga a modellnév (angol felület);
          // a magyar "Modell választása, jelenlegi: …" mondatot nem bántjuk.
          var title = button.getAttribute("title") || "";
          if (title.indexOf("Auto") === 0 && title !== next) button.setAttribute("title", next);
        }

        /** Egy patch a következő képkockára (a MutationObserver vihar ellen). */
        function schedulePatch() {
          if (scheduled) return;
          scheduled = true;
          var run = function () { scheduled = false; patchLabel(); };
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
          else setTimeout(run, 16);
        }

        /** A panel SAJÁT sessionjének Auto-célja a hosttól. */
        function pollAutoTarget() {
          var sessionId = sessionIdNow();
          if (sessionId === null) {
            if (desired !== null || desiredSession !== null) {
              desired = null;
              desiredSession = null;
              schedulePatch();
            }
            return;
          }
          try {
            fetch("/ui-extras/auto-target?session=" + encodeURIComponent(sessionId), {
              method: "GET",
              credentials: "same-origin"
            })
              .then(function (response) { return response.json(); })
              .then(function (data) {
                if (sessionIdNow() !== sessionId) return; // közben sessiont váltottunk
                // `known === true` KELL: a régi host (session nélküli) válasza a
                // GLOBÁLIS célt adná vissza, az pedig épp a javítandó hiba.
                var label = data && data.ok && data.known === true && data.target && typeof data.target.label === "string" && data.target.label.length > 0
                  ? String(data.target.label)
                  : null;
                if (label !== desired || desiredSession !== sessionId) {
                  desired = label;
                  desiredSession = sessionId;
                  schedulePatch();
                }
              })
              .catch(function () { /* host/proxy áll: a címke marad */ });
          } catch (_e) { /* non-browser context; tolerált */ }
        }

        pollAutoTarget();
        timer = setInterval(pollAutoTarget, 5000);

        observer = new MutationObserver(schedulePatch);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });

        window.addEventListener("beforeunload", function () {
          if (observer) observer.disconnect();
          if (timer !== null) clearInterval(timer);
        });
      } catch (_err) {
        reportToHost("auto-live", "startAutoTargetOverlay init failed :: " + String(_err && _err.stack ? _err.stack : _err));
      }
    }

    /**
     * One label/value pair, styled like the built-in composer stats pills.
     *
     * A `strong` érték színe a TÉMA változója, nem fix fehér: az egyenleg az
     * egyetlen `strong` pill, és a beégetett `#f9fafb` világos módban fehér
     * maradt a fehér háttéren — az egyenleg csak sötét módban látszott
     * (mért hiba, 2026-10-02). A `--dsw-alias-label-primary` sötétben
     * majdnem fehér, világosban majdnem fekete.
     */
    /** A statisztikai lábléc tooltipjének megengedett maximális szélessége. */
    var FOOTER_TIP_MAX_W = 640;

    /**
     * A statisztikai lábléc saját, HTML-ben rajzolt tooltipje.
     *
     * MIÉRT NEM `title`: a Chromium a natív tooltipet az operációs rétegben
     * rajzolja, és KEMÉNY magasságkorlátja van (~520 px, kb. 26 sor). A hosszú
     * statisztika végét ezért levágja — sem CSS-sel, sem JS-ből nem növelhető
     * (mért hiba, képernyőképen: a „Megjegyzés: az…” sor félbevágva).
     *
     * Ez a komponens ezért a `document.body`-ba portol egy abszolút pozíciójú
     * dobozt: nincs magasságkorlát, a tartalom pedig görgethető, ha a sor fölé
     * nem fér el. Egyszerre egyetlen ilyen elem létezik (a hívó egyetlen
     * állapotából).
     *
     * A doboz `pointer-events: none`, azaz NEM vesz fel egér-eseményt. Ez a
     * hiba javítása: korábban a kurzor fölé rajzolt doboz „megfogta” az egeret,
     * ezért a lábléc elhagyásakor nem tűnt el, hanem követte felfelé a
     * kurzort, és eltakarta a beviteli mezőt (mért hiba, 2026-10-23). A
     * tartalmat a lábléc fölötti görgő mozgatja, nem a doboz fölötti.
     */
    function FooterTip(props) {
      if (!reactDom || typeof document === "undefined") return null;
      var tip = props.tip;
      if (!tip || !tip.text) return null;

      var vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      var vh = typeof window !== "undefined" ? window.innerHeight : 800;
      var maxWidth = Math.min(FOOTER_TIP_MAX_W, vw - 24);

      // A tooltip a KURZOR fölött jelenik meg (nem a sor teteje fölött): így
      // nem nyúlik fel a beviteli mezőre, hanem ott marad, ahol az egér van.
      var anchorX, anchorY;
      if (typeof tip.x === "number" && typeof tip.y === "number") {
        anchorX = tip.x;
        anchorY = tip.y;
      } else if (tip.rect) {
        anchorX = tip.rect.left;
        anchorY = tip.rect.top;
      } else {
        anchorX = 16;
        anchorY = vh - 40;
      }

      var left = Math.max(12, Math.min(anchorX - 12, vw - maxWidth - 12));
      var bottom = vh - anchorY + 14;              // 14 px-rel a kurzor fölé
      var maxHeight = Math.max(140, anchorY - 24); // a kurzor fölötti hely

      return reactDom.createPortal(
        jsx.jsx("div", {
          "data-dsh-ui-extras": "footer-tip",
          ref: props.boxRef,
          style: {
            position: "fixed",
            left: left + "px",
            bottom: bottom + "px",
            zIndex: 2147483000,
            boxSizing: "border-box",
            width: "max-content",
            maxWidth: maxWidth + "px",
            maxHeight: maxHeight + "px",
            // A doboz nem vesz fel egeret (a kurzorral együtt ne kövesse a
            // beviteli mezőre), ezért a görgetősáv itt csak elhalványult
            // lehetőség lenne: a hosszú tartalmat a lábléc fölötti görgő
            // mozgatja (lásd a StatsBar wheel listenerét).
            overflow: "hidden",
            pointerEvents: "none",
            padding: "10px 14px",
            borderRadius: "10px",
            border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.16))",
            background: "var(--dsw-alias-bg-layer-3, #242427)",
            color: "var(--dsw-alias-label-primary, #f5f5f5)",
            boxShadow: "0 10px 32px rgba(0,0,0,.45)",
            fontSize: "13px",
            lineHeight: "20px",
            whiteSpace: "pre-line",
            wordBreak: "break-word",
            overflowWrap: "anywhere",
            fontVariantNumeric: "tabular-nums"
          },
          children: tip.text
        }),
        document.body
      );
    }

    function Pill(props) {
      return jsx.jsxs("span", {
        onMouseEnter: props.onMouseEnter,
        onMouseLeave: props.onMouseLeave,
        style: { display: "inline-flex", alignItems: "center", gap: "5px", whiteSpace: "nowrap", cursor: "default" },
        children: [
          jsx.jsx("span", { style: { opacity: 0.6 }, children: props.label }),
          jsx.jsx("span", {
            style: {
              fontWeight: props.strong ? 600 : 400,
              color: props.strong ? "var(--dsw-alias-label-primary, inherit)" : "inherit"
            },
            children: props.value
          })
        ]
      });
    }

    /**
     * Extended composer statistics row: the built-in numbers (turns, steps,
     * tokens, cache hit) plus cost, live account balance and the peak/off-peak
     * state with the next switch in Hungarian local time.
     */
    function StatsBar(props) {
      var t = typeof props.t === "function" ? props.t : function (key) { return key; };
      // Two registrations render this row: the regular one below the composer
      // card (active sessions) and the hero one above the card (blank sessions,
      // where the composer dock does not exist). Exactly one of them is on
      // screen at a time.
      var phase = useConversationPhase();
      var heroVariant = props.heroVariant === true;

      // Egyetlen tooltip-állapot: egyszerre CSAK egy tooltip lehet látható.
      var tipState = react.useState(null);
      var tip = tipState[0];
      var setTip = tipState[1];

      // A lábléc-sor és a tooltip-doboz referenciája: a sor rectje dönti el,
      // hogy az egér még a láblécen van-e, a doboz pedig a görgetést kapja
      // (a tooltip maga nem vesz fel mutató-eseményt).
      var rowRef = react.useRef(null);
      var tipBoxRef = react.useRef(null);

      /**
       * Azonnali elrejtés: amint az egér elhagyja a láblécet, a tooltip
       * eltűnik.
       *
       * KORÁBBAN 180 ms késleltetés volt, hogy az egér átmozdítható legyen a
       * tooltipre (görgetéshez). Épp ez volt a hiba oka: a kurzor fölé
       * rajzolt doboz „megfogta” az egeret, így a lábléc elhagyásakor nem
       * tűnt el, hanem követte felfelé a kurzort, és eltakarta a beviteli
       * mezőt (mért hiba, 2026-10-23). A hosszú tartalmat ezért a lábléc
       * fölötti görgő mozgatja — lásd a wheel listenert lejjebb.
       */
      function hideTip() {
        setTip(null);
      }

      /**
       * Igaz, ha a leave-esemény helye még a lábléc-soron belül van.
       *
       * A React a leave-eket a DOM-sorrendben (belülről kifelé) küldi, ezért
       * a pill elhagyásakor nem tudhatjuk, hogy a soron belül maradt-e az
       * egér: ezt a rect dönti el. Kifelé lépésnél a tooltipnek azonnal
       * el kell tűnnie (különben a beviteli mező fölé kerül).
       */
      function pointerInsideRow(event) {
        var row = rowRef.current;
        if (row === null || typeof row.getBoundingClientRect !== "function") return false;
        if (event === null || event === undefined) return false;
        if (typeof event.clientX !== "number" || typeof event.clientY !== "number") return false;
        var rect = row.getBoundingClientRect();
        return event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
      }

      function showTip(text, event) {
        if (!text) { hideTip(); return; }
        var x = typeof event.clientX === "number" ? event.clientX : null;
        var y = typeof event.clientY === "number" ? event.clientY : null;
        var rect = null;
        if (x === null || y === null) {
          var el = event && event.currentTarget;
          rect = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        }
        setTip({ text: text, x: x, y: y, rect: rect });
      }

      // A tooltip `pointer-events: none`, tehát nem görgethető a doboz fölött:
      // a rendelkezésre álló helynél magasabb tartalmat a LÁBLÉC fölötti
      // görgő mozgatja. Csak akkor nyeljük el a görgőt, ha a doboz tényleg
      // túllóg — különben a normál görgetés marad. Natív, NEM passzív
      // listener kell: a React `onWheel`-je passzív, ott a preventDefault
      // hatástalan lenne. Minden új tooltip a tetejéről indul.
      react.useEffect(function () {
        var box = tipBoxRef.current;
        if (box !== null) box.scrollTop = 0;
        var row = rowRef.current;
        if (tip === null || row === null) return undefined;
        function onWheel(event) {
          var current = tipBoxRef.current;
          if (current === null) return;
          if (current.scrollHeight <= current.clientHeight + 1) return;
          current.scrollTop += event.deltaY;
          event.preventDefault();
        }
        row.addEventListener("wheel", onWheel, { passive: false });
        return function () { row.removeEventListener("wheel", onWheel); };
      }, [tip]);

      var tickState = react.useState(function () { return new Date(); });
      var now = tickState[0];
      var setNow = tickState[1];

      var balanceState = react.useState({ status: "loading" });
      var balance = balanceState[0];
      var setBalance = balanceState[1];

      // Az Alibaba VALODI havi szamlaja (BSS OpenAPI, RAM AccessKey-jel a
      // hoston). Az Alibaba pay-as-you-go, ezert itt nincs "egyenleg": a
      // fizetendo szamla a ertelmes szam, es azt negativ elojellel mutatjuk.
      var alibabaState = react.useState({ status: "loading", data: null });
      var alibabaBillState = alibabaState[0];
      var setAlibabaBill = alibabaState[1];

      // OpenRouter egyenleg (pay-as-you-go: feltoltott kredit - hasznalat).
      // 2026-10-26: a lablec harmadik szama; a 10 USD feltoltes utan a :free
      // napi keret 1000 (a tooltip is innen veszi a bontast).
      var openrState = react.useState({ status: "loading", data: null });
      var openrBalanceState = openrState[0];
      var setOpenrBalance = openrState[1];

      // The 30-day usage aggregate, computed and priced on the host from the
      // durable session logs. `status` distinguishes "still loading" from "the
      // host cannot answer" (an older host half has no /ui-extras/usage route),
      // so the tooltip never lies about which one it is.
      var usageState = react.useState({ status: "loading", summary: null });
      var usageStatus = usageState[0];
      var setUsageState = usageState[1];

      react.useEffect(function () {
        var timer = setInterval(function () { setNow(new Date()); }, 20000);
        return function () { clearInterval(timer); };
      }, []);

      // Live balance from the host half; the API key stays on the server.
      react.useEffect(function () {
        var alive = true;

        function load() {
          fetch(BALANCE_ROUTE, { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (data) {
              if (!alive) return;
              if (data && data.ok === true) setBalance({ status: "ready", data: data });
              else setBalance({ status: "error", error: (data && data.error) || "unknown" });
            })
            .catch(function (error) {
              if (alive) setBalance({ status: "error", error: String(error && error.message ? error.message : error) });
            });
        }

        load();
        var timer = setInterval(load, BALANCE_REFRESH_MILLISECONDS);
        return function () { alive = false; clearInterval(timer); };
      }, []);

      // Az Alibaba-szamla ugyanazon az utemen, ugyanazzal a gyakorisaggal.
      react.useEffect(function () {
        var alive = true;
        function load() {
          fetch(ALIBABA_ROUTE, { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (data) {
              if (!alive) return;
              if (data && data.ok === true) setAlibabaBill({ status: "ready", data: data });
              else setAlibabaBill({ status: "error", data: data || null });
            })
            .catch(function (error) {
              if (alive) setAlibabaBill({ status: "error", data: { error: String(error && error.message ? error.message : error) } });
            });
        }
        load();
        var timer = setInterval(load, BALANCE_REFRESH_MILLISECONDS);
        return function () { alive = false; clearInterval(timer); };
      }, []);

      // Az OpenRouter-egyenleg ugyanazon az utemen, ugyanazzal a gyakorisaggal.
      react.useEffect(function () {
        var alive = true;
        function load() {
          fetch(OPENROUTER_ROUTE, { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (data) {
              if (!alive) return;
              if (data && data.ok === true) setOpenrBalance({ status: "ready", data: data });
              else setOpenrBalance({ status: "error", data: data || null });
            })
            .catch(function (error) {
              if (alive) setOpenrBalance({ status: "error", data: { error: String(error && error.message ? error.message : error) } });
            });
        }
        load();
        var timer = setInterval(load, BALANCE_REFRESH_MILLISECONDS);
        return function () { alive = false; clearInterval(timer); };
      }, []);

      // The 30-day usage: one request per session (the host prices that session
      // from its own log) and a refresh on the same beat as the balance.
      var sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
      react.useEffect(function () {
        var alive = true;

        function load() {
          fetch(USAGE_ROUTE + "?days=" + String(USAGE_DAYS) + (sessionId === "" ? "" : "&session=" + encodeURIComponent(sessionId)),
            { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (data) {
              if (!alive) return;
              if (data && data.ok === true) setUsageState({ status: "ready", summary: data });
              else setUsageState({ status: "error", summary: null });
            })
            .catch(function () {
              if (alive) setUsageState({ status: "error", summary: null });
            });
        }

        load();
        var timer = setInterval(load, BALANCE_REFRESH_MILLISECONDS);
        return function () { alive = false; clearInterval(timer); };
      }, [sessionId]);

      var usage = null;
      var stats = null;
      try {
        if (props && typeof props.useProjection === "function") {
          usage = props.useProjection("tokenUsage") || null;
          stats = props.useProjection("sessionStats") || null;
        }
      } catch (e) { }

      var offPeak = isOffPeak(now);
      var switchAt = nextSwitch(now);
      var cacheHit = usage ? cacheHitPercent(usage) : null;

      // A DeepSeek API a TELJES elérhető egyenleget adja: `total` = feltöltött +
      // jóváírt (grátisz). 2026-10-19: a lábléc-pill is ezt mutatja (a webes
      // konzollal egyezően) — korábban csak a feltöltött rész látszott, ami
      // kevesebbnek tűnt a valós egyenlegnél. A bontás a tooltipben marad.
      var dshBalance = balanceFigures(balance);
      var balanceTotal = dshBalance.total;
      var balanceCurrency = balance.status === "ready" && balance.data ? balance.data.currency : null;
      var balanceText;
      if (balance.status === "loading") balanceText = t("balanceLoading");
      else if (balance.status === "error") balanceText = t("balanceUnavailable");
      else balanceText = formatMoney(balanceTotal, balanceCurrency) || t("balanceUnavailable");

      // A missing switch is "later", never "?": the scan only returns nothing
      // when no flip exists inside its horizon, and a question mark next to a
      // state the row already knows reads like a broken row.
      var switchText = switchAt
        ? t("switch") + dayWord(switchAt, now, t) + hungarianTime(switchAt)
        : t("switch") + t("later");

      // Both lines are Hungarian local time: the row's "váltás" countdown is
      // local, so the window has to be local too.
      var peakWindowLocal = peakWindowsLocalText(now);

      // The cost and the daily average are NOT pills any more: a real figure
      // needs the whole history and the rate that applied per request, so both
      // live in this row's tooltip instead of posing as session numbers.
      var tooltipLines = [t("usageTooltipHead")];
      var usageSummary = usageStatus.status === "ready" ? usageStatus.summary : null;
      var sessionFigures = usageSummary && usageSummary.session ? usageSummary.session : null;
      // Koltseg-szolgaltato bontas (2026-10-14): a labléc "$DSH / $Alibaba"
      // parja es a statisztika provider-sorai ehhez a host-mezohoz nyulnak.
      // Regi host eseten mindez hianyzik, es minden a korabbi viselkedest
      // követi (csak az egyenleg-pill marad).
      var spend = usageSummary && usageSummary.spend ? usageSummary.spend : null;

      // ── Bruttó (fizetendő) ár (2026-11-20, felhasználói döntés) ──────────
      // A szorzók EGY helyen élnek: a host `pricing.gross` blokkjában. A host a
      // `costUsd` mezőkben MÁR a bruttó (áfás) összeget adja — 27% magyar ÁFA,
      // a DeepSeeknél további 6% DSH-pótdíj (×1,3462); az Alibaba és az
      // OpenRouter ×1,27. Ha a `basis` mező megvan, TILOS újra szorozni (az
      // kétszeres áfa lenne); régi host esetén (nincs ilyen blokk) a kliens
      // szoroz, hogy a szám ne hazudjon kevesebbet.
      //
      // AZ EGYENLEG KIVÉTEL: a lábléc pilljein a szolgáltató számláján lévő,
      // szinkronizált összeg áll — az NEM számított ár, ezért nincs rajta
      // áfaszorzó (a felhasználói döntés szerint ez marad a feltüntetett érték).
      var TAX = usageSummary && usageSummary.pricing && usageSummary.pricing.gross ? usageSummary.pricing.gross : null;
      var GROSS_BASIS = TAX !== null && TAX.basis === "gross";
      var VAT_PERCENT_SHOWN = TAX !== null && typeof TAX.vatPercent === "number" ? TAX.vatPercent : 27;
      var DSH_SURCHARGE_SHOWN = TAX !== null && typeof TAX.dshSurchargePercent === "number" ? TAX.dshSurchargePercent : 6;
      var VAT_RATE = 1 + VAT_PERCENT_SHOWN / 100;
      var DSH_RATE = Number((VAT_RATE * (1 + DSH_SURCHARGE_SHOWN / 100)).toFixed(4));
      // Az Alibaba-számla (API) NETTÓ összeg: a fizetendő érték a ×1,27.
      var ALIBABA_VAT_RATE = VAT_RATE;
      var grossOf = function (value, rate) {
        var amount = typeof value === "number" ? value : 0;
        return GROSS_BASIS ? amount : amount * rate;
      };
      var grossRateOfFamily = function (family) {
        return String(family || "") === "deepseek" ? DSH_RATE : VAT_RATE;
      };
      // A szorzók/összegzés a modul-szintű `grossRateOfModelName` /
      // `grossFromModels` (a tesztek is ezeket mérik, lásd check-plugin.mjs).
      var grossRates = { vat: VAT_RATE, dsh: DSH_RATE };
      var grossOptions = { basis: GROSS_BASIS ? "gross" : "net", rates: grossRates };
      /**
       * A kiválasztott ablak bruttó összege: a `perModel` bontásból PONTOSAN
       * (modellenként ugyanaz a szorzó, mint a hoston); ha nincs bontás, a
       * konzervatív DSH szorzó.
       */
      var windowModels = usageSummary !== null ? grossFromModels(usageSummary.perModel, "costUsd", grossOptions) : null;
      // A megtakarítás baseline-ja mindig a DSH áron számolódik (egységes szorzó).
      var baselineRate = GROSS_BASIS ? 1 : DSH_RATE;
      if (usageSummary !== null) {
        tooltipLines.push(t("usageGrossLine", {
          vat: String(VAT_PERCENT_SHOWN),
          dsh: String(DSH_SURCHARGE_SHOWN),
          dshRate: String(DSH_RATE).replace(".", ","),
          othersRate: String(VAT_RATE).replace(".", ",")
        }));
      }
      var providerLines = [];
      // A bruttó összeg a modell-bontásból pontos; ha nincs bontás (nagyon régi
      // host), a DSH szorzó a becslés.
      var windowFactor = windowModels !== null ? windowModels.factor : DSH_RATE;
      var grossWindow = function (value) {
        var amount = typeof value === "number" ? value : 0;
        return GROSS_BASIS ? amount : amount * windowFactor;
      };
      if (sessionFigures !== null) {
        tooltipLines.push(t("usageSessionCost", { cost: formatUsd(grossWindow(sessionFigures.costUsd)) }));
      } else if (usage) {
        tooltipLines.push(t("usageSessionTokens", { tokens: formatCount(totalTokensOf(usage)) }));
      }
      if (usageSummary && usageSummary.totals) {
        var totals = usageSummary.totals;
        var windowCost = grossWindow(totals.costUsd);
        tooltipLines.push(t("usageWindowCost", { days: String(usageSummary.days), cost: formatUsd(windowCost) }));
        tooltipLines.push(t("usageWindowAverage", { days: String(usageSummary.days), cost: formatUsd(windowCost / Math.max(1, usageSummary.days)) }));
        if (usageSummary.activeDays > 0) {
          tooltipLines.push(t("usageActiveDays", {
            days: String(usageSummary.activeDays),
            cost: formatUsd(windowCost / usageSummary.activeDays)
          }));
        }
        tooltipLines.push(t("usageWindowTokens", {
          days: String(usageSummary.days),
          total: formatCount(totals.total),
          miss: formatCount(totals.miss),
          hit: formatCount(totals.hit),
          out: formatCount(totals.out)
        }));
        tooltipLines.push(t("usageWindowRequests", { count: String(totals.requests) }));

        // Megtakaritas a delegalt (subagent) munkabol. A host a
        // `delegated` blokkot adja vissza; ha meg nincs benne (regi host),
        // ezt a szakaszt kihagyjuk, hogy a tooltip ne hazudjon.
        //
        // Ketfele delegalas van, es a kulonbseg LATSZIK: ami a 0 aron szamolt
        // ingyenes lancon ment (`delegated.free`), az megtakaritas; ami
        // delegalva is a fizetos route-on futott (`delegated.paid`), az nem.
        // A regi host csak az osszevont szamokat adja — akkor arra esunk vissza.
        var delegated = usageSummary.delegated;
        if (delegated && typeof delegated.requests === "number") {
          tooltipLines.push("");
          tooltipLines.push(t("usageSavingsHead"));
          if (delegated.requests > 0) {
            var freePocket = delegated.free && typeof delegated.free.requests === "number" ? delegated.free : null;
            var paidPocket = delegated.paid && typeof delegated.paid.requests === "number" ? delegated.paid : null;
            var freeSaving = typeof delegated.freeSavingsUsd === "number" ? delegated.freeSavingsUsd : (delegated.savedUsd || 0);
            // A megtakarítás is BRUTTÓ: a baseline a DSH áfás árán számol, tehát
            // egységes szorzóval (a régi host nettó számát itt szorozzuk).
            var freeSavingShown = freeSaving * baselineRate;
            tooltipLines.push(t("usageSavingsAmount", { saved: formatUsd(freeSavingShown) }));
            // A delegált modellek bontása: modellenként pontos bruttó.
            var delegatedModelsAll = Array.isArray(delegated.models) ? delegated.models : [];
            var paidModels = delegatedModelsAll.filter(function (entry) { return entry.free !== true; });
            var paidModelsGross = grossFromModels(paidModels, "costUsd", grossOptions);
            if (freePocket !== null && paidPocket !== null) {
              tooltipLines.push(t("usageDelegatedFree", {
                requests: formatCount(freePocket.requests),
                cost: formatUsd(grossWindow(freePocket.costUsd || 0)),
                sessions: formatCount(freePocket.sessions || 0)
              }));
              tooltipLines.push(t("usageDelegatedPaid", {
                requests: formatCount(paidPocket.requests),
                cost: formatUsd(paidModelsGross !== null ? paidModelsGross.gross : grossWindow(paidPocket.costUsd || 0))
              }));
            }
            tooltipLines.push(t("usageSavingsShare", {
              delegated: formatCount(delegated.requests),
              total: formatCount(totals.requests),
              share: Math.round((delegated.share || 0) * 1000) / 10 + "%"
            }));
            var delegatedModels = delegatedModelsAll.slice(0, 5);
            for (var modelIndex = 0; modelIndex < delegatedModels.length; modelIndex++) {
              var entry = delegatedModels[modelIndex];
              tooltipLines.push(t("usageDelegatedModel", {
                tag: entry.free === true ? t("usageDelegatedFreeTag") : t("usageDelegatedPaidTag"),
                model: entry.model || t("unknown"),
                requests: formatCount(entry.requests || 0),
                cost: formatUsd(grossOf(entry.costUsd || 0, grossRateOfModelName(entry.model, grossRates)))
              }));
            }
            if (freePocket === null || paidPocket === null) {
              // Regi host: a fa, osszevont sor marad, hogy ne vesszen el az adat.
              tooltipLines.push(t("usageSavingsDetail", {
                cost: formatUsd(grossWindow(delegated.costUsd || 0)),
                model: delegated.baselineModel || "deepseek-flash",
                baseline: formatUsd((delegated.baselineUsd || 0) * baselineRate),
                sessions: formatCount(delegated.sessions || 0)
              }));
            }
            if (typeof delegated.lastAt === "number") {
              tooltipLines.push(t("usageDelegatedLast", { when: formatCommitStamp(delegated.lastAt) }));
            }
          } else {
            tooltipLines.push(t("usageSavingsNone"));
          }
        }

        // ── Szolgaltato szerinti bontas (2026-10-14) ──────────────────────
        // A statisztika eddig csak osszevont szamokat mutatott; itt latszik,
        // mennyi ment DeepSeekre, az Alibaba EU-ra, a SZINGAPURI ingyenes
        // keretre es az ingyenes fallback-lancra.
        var providers = Array.isArray(usageSummary.byProvider) ? usageSummary.byProvider : [];
        if (providers.length > 0) {
          providerLines.push(t("usageProviderHead", { days: String(usageSummary.days) }));
          for (var providerIndex = 0; providerIndex < providers.length; providerIndex++) {
            var provider = providers[providerIndex];
            if (!provider || (provider.requests || 0) === 0) continue;
            if (provider.family === "free") {
              providerLines.push(t("usageProviderFree", {
                label: provider.label || provider.family,
                requests: formatCount(provider.requests || 0),
                tokens: formatCount(provider.tokens || 0)
              }));
            } else {
              // A host BRUTTÓ költséget ad (27% áfa, a DSH-nál +6%); csak a
              // régi host nettó számát kell itt felszorozni (lásd GROSS_BASIS).
              var adjustedCost = grossOf(provider.costUsd, grossRateOfFamily(provider.family));
              providerLines.push(t("usageProviderLine", {
                label: provider.label || provider.family,
                cost: formatUsd(adjustedCost),
                requests: formatCount(provider.requests || 0),
                tokens: formatCount(provider.tokens || 0)
              }));
            }
          }
          var sgInfo = usageSummary.alibabaSg;
          if (sgInfo && (sgInfo.usedTokens || 0) > 0) {
            var sgTop = Array.isArray(sgInfo.models) && sgInfo.models.length > 0 ? sgInfo.models[0] : null;
            if (sgTop !== null) {
              providerLines.push(t("usageAlibabaSgQuota", {
                model: sgTop.model || t("unknown"),
                used: formatCount(sgTop.tokens || 0),
                quota: formatCount(sgInfo.quotaTokensPerModel || 0),
                percent: Math.round((sgTop.usedShare || 0) * 1000) / 10 + "%",
                free: formatUsd(grossOf(sgInfo.freeUsd, VAT_RATE)),
                paid: formatUsd(grossOf(sgInfo.paidUsd, VAT_RATE))
              }));
            }
          }
          providerLines.push(t("usageAlibabaNote"));
          // Bruttó (áfás) ár kimondva — a százalékok a host `pricing.gross`
          // blokkjából jönnek, nem a kliensbe égetett számból.
          providerLines.push(t("usageTaxNote", {
            dsFee: String(DSH_SURCHARGE_SHOWN),
            aliVat: String(VAT_PERCENT_SHOWN),
            dshRate: String(DSH_RATE).replace(".", ","),
            othersRate: String(VAT_RATE).replace(".", ",")
          }));
          providerLines.push(t("usageAlibabaNote2"));
          tooltipLines.push("");
          for (var lineIndex = 0; lineIndex < providerLines.length; lineIndex++) {
            tooltipLines.push(providerLines[lineIndex]);
          }
        }
        if (balance.status === "ready" && spend !== null) {
          // Az egyenleg nem tunik el: a koltseg-par tooltipjebe kerul.
          tooltipLines.push(t("usageBalanceLine", { balance: balanceText }));
        }
      } else if (usageStatus.status === "error") {
        tooltipLines.push(t("usageUnavailable"));
      } else {
        tooltipLines.push(t("usageLoading"));
      }
      tooltipLines.push(t("usagePeakNote", { window: peakWindowLocal }));
      // A tooltip saját HTML-dobozban jelenik meg (FooterTip), ezért a hosszú
      // sorokat nem kell kézzel törni: a doboz 640 px széles, és a CSS tördeli
      // a szöveget. Így semmi nem vágódik le.
      var rowTitle = tooltipLines.join("\n");

      var pills = [];
      if (stats && stats.turns > 0) pills.push({ label: "", value: stats.turns + " " + t("turns"), title: null });
      if (stats && stats.steps > 0) pills.push({ label: "", value: stats.steps + " " + t("steps"), title: null });
      if (usage) pills.push({ label: t("token"), value: formatCount(totalTokensOf(usage)), title: null });
      if (cacheHit !== null) pills.push({ label: t("cache"), value: cacheHit + "%", title: null });
      // 2026-10-14: a lablécben a DeepSeek-EGYENLEG helyett a tenyleges
      // koltseg parja all — "$DeepSeek / $Alibaba" —, mert az egyenleg nem
      // mondja meg, mennyi ment el melyik szolgaltatora. Az egyenleg nem
      // vesz el: a pill tooltipjeben ott marad. Ha a host meg a regi (nincs
      // `spend` mezo), valtozatlanul az egyenleg-pill jelenik meg.
      if (spend !== null) {
        // BAL oldal: a DeepSeek szamlan ELERHETO egyenleg (a
        // /ui-extras/balance valaszabol, a sajat penznemeben) — ez a kerdes
        // targya: "a DSH-bol a hatralevot kell mutatni".
        // JOBB oldal: az Alibaba kivetelen tartozasa (OutstandingAmount) —
        // fizetes utan 0 lesz. Ha nincs OutstandingAmount, fallback
        // PretaxGrossAmount (a teljes ciklus koszsa +27% АFA).
        // Pay-as-you-go, nincsen elore feltoltott egyenlege.
        // 2026-10-19: a pillen a TELJES elerheto egyenleg megy (total =
        // feltoltott + jovairt/gratisz), mert a webes konzol is ezt mutatja —
        // a feltoltott resz onmagaban kevesebbnek tunt a valos egyenlegnel.
        // A feltoltott/gratisz bontas a tooltipben marad.
        var dshToppedUp = dshBalance.toppedUp;
        var dshGranted = dshBalance.granted;
        var dshShown = dshBalance.shown;
        var dshBalanceText = balance.status === "ready"
          ? (formatMoney(dshShown, balanceCurrency) || t("balanceUnavailable"))
          : (balance.status === "loading" ? t("balanceLoading") : t("balanceUnavailable"));
        var alibabaBillData = alibabaBillState.status === "ready" ? alibabaBillState.data : null;
        // 2026-01-XX: DSH +6 % díjat számít fel, az Alibaba 27 % ÁFÁT raktal a
        // negatív egyenlegre. A összehasonlításhoz a bruttó értékeket használjuk:
        // Alibaba = pretaxGrossAmount (vagy ×1.27 ha nincs), DSH = a host BRUTTÓ
        // száma (régi hostnál ×1,3462). A szorzók a `pricing.gross` blokkból,
        // illetve a VAT_RATE / DSH_RATE párosból jönnek (lásd feljebb).
        var aliPretax = alibabaBillData !== null && typeof alibabaBillData.pretaxAmount === "number"
          ? alibabaBillData.pretaxAmount
          : null;
        var aliOutstanding = alibabaBillData !== null && typeof alibabaBillData.outstandingAmount === "number"
          ? alibabaBillData.outstandingAmount
          : null;
        // OutstandingAmount: ez a valodi kivetelen tartozas — fizetes utan 0 lesz.
        // Ha nincs vagy negativ, fallback PretaxGrossAmount (a ciklus kozonti brutto).
        var aliPretaxGross = alibabaBillData !== null
          ? (alibabaBillData.pretaxGrossAmount ?? (aliPretax !== null ? aliPretax * ALIBABA_VAT_RATE : null))
          : null;
        var aliAmount = (aliOutstanding > 0)
          ? aliOutstanding
          : (aliPretaxGross ?? (aliPretax ?? grossOf(spend.alibabaUsd, VAT_RATE)));
        // A mínusz SZÁNDÉKOS (egyeztetett működés, 2026-11-17): az Alibaba-
        // egyenleg NEGATÍVBA megy (azaz tartozás), ezért a szám elé mindig
        // mínusz kerül — nulla tartozásnál is `-$0.00`, mert az a "nulla
        // egyenleg" megjelenítése a tartozás-oldalon. EZT NE „javítsd" előjel-
        // levágással: a felhasználó kifejezetten ezt a formát kérte.
        var aliSpendText = "-" + formatUsd2(aliAmount);
        // FORDULONAP: a szamla a ciklus (naptari honap) zarasa utan esedekes.
        // A ciklus-vegat a cycle mezobol szamoljuk (a honap 0. napja = utolso nap).
        var cycleClose = null;
        var cycleDaysLeft = null;
        if (alibabaBillData !== null) {
          var cycleMatch = /^(\d{4})-(\d{2})$/.exec(String(alibabaBillData.cycle || ""));
          if (cycleMatch !== null) {
            var closeDate = new Date(Number(cycleMatch[1]), Number(cycleMatch[2]), 0, 23, 59, 59);
            cycleClose = closeDate.getFullYear() + "-" + String(closeDate.getMonth() + 1).padStart(2, "0") + "-" + String(closeDate.getDate()).padStart(2, "0");
            cycleDaysLeft = Math.max(0, Math.ceil((closeDate.getTime() - now.getTime()) / 86400000));
          }
        }
        // A natív tooltip NEM tori a hosszu sorokat: a veguk a kepernyo szelen
        // levagodik (merve). Ezert minden sor rovid, es a hosszu tartalom
        // tobb sorra bontva megy — igy minden elfer.
        var spendTitleLines = [
          t("spendPairTitle"),
          t("spendPairBalance", { balance: dshBalanceText, currency: balanceCurrency || "?" }),
          t("spendPairBalanceBreakdown", {
            total: formatMoney(balanceTotal, balanceCurrency) || "-",
            granted: dshGranted === null ? "-" : (formatMoney(dshGranted, balanceCurrency) || "-"),
            toppedUp: dshToppedUp === null ? "-" : (formatMoney(dshToppedUp, balanceCurrency) || "-")
          }),
        ];
        if (alibabaBillData !== null) {
          // A számla bruttó összege: PretaxGrossAmount, vagy ha nincs,
          // akkor PretaxAmount × 1.27 (27 % magyar ÁFA).
          var billGross = alibabaBillData.pretaxGrossAmount
            ?? (alibabaBillData.pretaxAmount ? alibabaBillData.pretaxAmount * ALIBABA_VAT_RATE : 0);
          spendTitleLines.push(t("spendPairBill", {
            cycle: String(alibabaBillData.cycle || ""),
            amount: formatUsd(billGross),
            currency: String(alibabaBillData.currency || "USD")
          }));
          if (cycleClose !== null) {
            spendTitleLines.push(t("spendPairBillCycle", { close: cycleClose, daysLeft: String(cycleDaysLeft) }));
          }
          spendTitleLines.push(t("spendPairBillAvailable", {
            available: formatUsd(alibabaBillData.availableAmount || 0),
            models: String((alibabaBillData.models || []).length)
          }));
          // Kivetelen tartozas (OutstandingAmount): fizetes utan 0 lesz.
          if (alibabaBillData.outstandingAmount != null) {
            spendTitleLines.push(t("spendPairOutstanding", {
              outstanding: formatUsd(alibabaBillData.outstandingAmount)
            }));
          }
        } else {
          spendTitleLines.push(t("spendPairBillMissing", {
            error: String((alibabaBillState.data && alibabaBillState.data.error) || "nincs adat")
          }));
          spendTitleLines.push(t("spendPairBillHint"));
        }
        // A napló-alapú költés BRUTTÓ (a host már áfásan adja): Alibaba ×1,27,
        // DSH ×1,3462. Régi host esetén a grossOf szoroz.
        var aliLogGross = grossOf(spend.alibabaUsd, VAT_RATE);
        spendTitleLines.push(t("spendPairAlibaba", {
          spent: formatUsd(aliLogGross),
          eu: formatUsd(grossOf(spend.alibabaEuUsd, VAT_RATE)),
          sg: formatUsd(grossOf(spend.alibabaSgUsd, VAT_RATE)),
          sgFree: formatUsd(grossOf(spend.alibabaSgFreeUsd, VAT_RATE))
        }));
        // A DSH bruttó szorzója 1,3462 (27% áfa + 6% DSH-pótdíj).
        var dsHFee = grossOf(spend.deepseekUsd, DSH_RATE);
        var totalWithFees = dsHFee + aliLogGross;
        spendTitleLines.push(t("spendPairWindow", {
          days: String(usageSummary && usageSummary.days ? usageSummary.days : 30),
          deepseek: formatUsd(dsHFee),
          total: formatUsd(totalWithFees)
        }));
        for (var spendLineIndex = 0; spendLineIndex < providerLines.length; spendLineIndex++) {
          spendTitleLines.push(providerLines[spendLineIndex]);
        }
        if (balance.status === "error") spendTitleLines.push(t("balanceErrorTitle") + balance.error);
        // --- OpenRouter: a harmadik szam a lablecben (2026-10-26) -------------
        // Az Alibaba-tartozas negativ elojellel megy; a pozitiv egyenlegek ele
        // NEM teszunk "+"-t (zavaro volt) — csak a negativ kap "-"-t.
        var openrData = openrBalanceState.status === "ready" ? openrBalanceState.data : null;
        var openrAmount = openrData !== null && typeof openrData.balance === "number" ? openrData.balance : null;
        var openrText = openrAmount === null
          ? t("balanceUnavailable")
          : ((openrAmount < 0 ? "-" : "") + formatUsd2(Math.abs(openrAmount)));
        if (openrData !== null) {
          spendTitleLines.push(t("spendPairOpenRouter", {
            balance: formatUsd2(Math.abs(openrAmount || 0)),
            total: formatUsd2(openrData.totalCredits || 0),
            used: formatUsd2(openrData.totalUsage || 0)
          }));
        } else {
          spendTitleLines.push(t("spendPairOpenRouterMissing", {
            error: String((openrBalanceState.data && openrBalanceState.data.error) || "nincs adat")
          }));
        }
        // A DSH-egyenleg is elojellel megy a pillre; a penznemet a formatMoney adja.
        // Pozitiv ertek elott NINCS "+" (zavaró, 2026-10-26-i visszajelzes) — csak a negativ kap "-"-t.
        var dshPillText = balance.status !== "ready"
          ? dshBalanceText
          : ((Number(dshShown) < 0 ? "-" : "") + (formatMoney(Math.abs(Number(dshShown)), balanceCurrency) || t("balanceUnavailable")));
        pills.push({
          label: t("spendPair"),
          value: dshPillText + " / " + aliSpendText + " / " + openrText,
          strong: balance.status === "ready",
          title: spendTitleLines.join("\n")
        });
      } else {
        pills.push({
          label: t("balance"),
          value: balanceText,
          strong: balance.status === "ready",
          title: balance.status === "error" ? t("balanceErrorTitle") + balance.error : t("balanceTitle")
        });
      }
      pills.push({ label: offPeak ? t("offPeak") : t("peak"), value: switchText, title: t("usagePeakNote", { window: peakWindowLocal }) });

      // Every hook above has run: this early return is phase-only.
      if (!phaseServesView(heroVariant, phase)) return null;

      var rowStyle = {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "center",
        gap: "6px 14px",
        boxSizing: "border-box",
        width: "100%",
        maxWidth: "100%",
        margin: 0,
        padding: "2px 8px",
        background: "transparent",
        color: "inherit",
        fontSize: "12px",
        lineHeight: "18px",
        fontVariantNumeric: "tabular-nums",
        opacity: 0.85,
        overflow: "hidden"
      };
      // The hero copy is a flex child of the composer stack, whose height is
      // tight enough to squeeze it: measured live, the row collapsed from its
      // natural 22px to 8px and its own `overflow: hidden` then cut the text
      // away — the row was in the DOM, yet unreadable. `flex: none` keeps the
      // line; if the stack then overflows on a very short window it scrolls,
      // which is the better failure.
      if (heroVariant) rowStyle.flex = "none";

      return jsx.jsxs("div", {
        "data-dsh-ui-extras": "stats",
        // A sor rectje alapján dől el, hogy az egér még a láblécen van-e.
        ref: rowRef,
        // Nincs natív `title`: a Chromium a hosszú tartalmat levágná. A lábléc
        // saját, portálba rajzolt tooltipet használ (FooterTip).
        onMouseEnter: function (event) { showTip(rowTitle, event); },
        // A lábléc elhagyásakor a tooltip AZONNAL eltűnik: nem követi tovább
        // felfelé az egeret a beviteli mező fölé.
        onMouseLeave: hideTip,
        style: rowStyle,
        children: [
          pills.map(function (item, index) {
            // Minden pill a saját (részletes) tooltipjét mutatja; ha nincs sajátja,
            // akkor a sor összegző tartalmát — így nem marad tooltip nélküli elem.
            var text = typeof item.title === "string" && item.title !== "" ? item.title : rowTitle;
            return jsx.jsx(Pill, {
              label: item.label,
              value: item.value,
              strong: item.strong,
              onMouseEnter: function (event) {
                event.stopPropagation();
                showTip(text, event);
              },
              // A pill elhagyásakor a sor összegzője marad látható — de CSAK
              // akkor, ha az egér még a soron van. Ha kifelé lépett, a
              // tooltipnek nyoma vész (különben a kurzorral együtt felfelé
              // kúszna a beviteli mező fölé).
              onMouseLeave: function (event) {
                if (pointerInsideRow(event)) showTip(rowTitle, event);
                else hideTip();
              }
            }, index);
          }),
          jsx.jsx(FooterTip, {
            tip: tip,
            boxRef: tipBoxRef
          }, "footer-tip")
        ]
      });
    }

    // ------------------------------------------------- remembered approvals
    //
    // The approval prompt (the yellow card that takes over the composer) asks a
    // one-shot question: the built-in seam has `allowed-once` and nothing else,
    // so the same escalation asks again every time. This plugin takes over that
    // card and adds two "remember" answers, which the HOST stores per approval
    // TYPE; from then on the host answers the request itself and the card is not
    // shown at all. Everything the user must decide stays visible: which tool
    // asks, which access type the answer would cover, and the exact command.

    /** Where the host half keeps the remembered approval types. */
    var APPROVALS_ROUTE = "/ui-extras/approvals";

    /**
     * The card's own class names and styles.
     *
     * The built-in card's stylesheet belongs to another plugin, so it is not
     * addressable from here; these rules reproduce that look through the same
     * theme variables, with the plugin's own prefix. Injected once.
     */
    var APPROVAL_CSS = [
      ".uix-appr-root{padding:8px calc(var(--dsh-composer-side-clearance,16px) + 16px) 12px;display:flex;flex-direction:column;align-items:center}",
      ".uix-appr-card{width:100%;max-width:var(--dsh-chat-content-width,760px);border:1px solid var(--dsw-alias-state-warn-secondary,#8a6d1f);background:var(--dsw-specific-input-major,#1b1b1d);box-shadow:var(--dsw-shadow-lv2,0 8px 24px rgba(0,0,0,.35));border-radius:20px;overflow:hidden}",
      ".uix-appr-strip{background:var(--dsw-alias-state-warn-tertiary,rgba(255,196,0,.14));color:var(--dsw-alias-state-warn-primary,#ffc400);align-items:center;gap:8px;padding:10px 16px;font-size:13px;line-height:18px;display:flex}",
      ".uix-appr-dot{background:var(--dsw-alias-state-warn-primary,#ffc400);border-radius:50%;width:8px;height:8px}",
      ".uix-appr-body{box-sizing:border-box;max-height:var(--dsh-composer-text-max-height,260px);flex-direction:column;gap:6px;padding:12px 16px 0;display:flex;overflow-y:auto}",
      ".uix-appr-headline{color:var(--dsw-alias-label-primary,inherit);font-size:15px;font-weight:500;line-height:24px}",
      ".uix-appr-line{color:var(--dsw-alias-label-tertiary,rgba(255,255,255,.66));font-size:12px;line-height:18px}",
      ".uix-appr-type{color:var(--dsw-alias-label-secondary,inherit);font-size:13px;line-height:20px}",
      ".uix-appr-command{color:var(--dsw-alias-label-tertiary,rgba(255,255,255,.66));font-family:var(--ds-font-family-code,ui-monospace,monospace);word-break:break-all;white-space:pre-wrap;font-size:13px;line-height:20px}",
      ".uix-appr-actions{justify-content:flex-end;align-items:center;gap:8px;padding:14px 16px;display:flex;flex-wrap:wrap}",
      ".uix-appr-hint{color:var(--dsw-alias-label-tertiary,rgba(255,255,255,.6));flex:1 1 100%;font-size:11px;line-height:16px}",
      ".uix-appr-status{color:var(--dsw-alias-label-secondary,inherit);flex:1 1 auto;font-size:11px;line-height:16px}",
      ".uix-appr-btn{border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.22));border-radius:10px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:13px;padding:6px 14px}",
      ".uix-appr-btn[disabled]{cursor:default;opacity:.5}",
      ".uix-appr-btn-primary{border-color:transparent;background:var(--dsw-alias-interactive-bg-primary,#4c7dff);color:#fff;font-weight:500}",
      ".uix-appr-btn-danger:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(255,0,0,.12));color:var(--dsw-alias-state-error-primary,#ff8a80);border-color:transparent}"
    ].join("");

    /** Install the card's stylesheet once per page. */
    function installApprovalStyles() {
      try {
        if (document.querySelector("style[data-dsh-ui-extras=approval-card]") !== null) return;
        var style = document.createElement("style");
        style.setAttribute("data-dsh-ui-extras", "approval-card");
        style.textContent = APPROVAL_CSS;
        document.head.appendChild(style);
      } catch (error) {
        reportToHost("approval styles", String(error && error.message ? error.message : error));
      }
    }

    /**
     * The ACTIVE locale id — never the raw value the service hands back.
     *
     * `ctx.locale.getLocale()` answers an immutable SNAPSHOT
     * (`{ active, locales, revision }`), not an id string. Reading it with
     * `String(...)` produced "[object Object]", which sent every branch that
     * compares it to the wrong side — that is why the language button started
     * as "EN" while Hungarian was on screen, and only corrected itself once a
     * click had written an id into local state.
     *
     * @param localeService - the injected locale service.
     * @returns the active id, falling back to the document language and finally
     *   to "hu", this installation's default.
     */
    function activeLocaleId(localeService) {
      try {
        var value = localeService.getLocale();
        if (typeof value === "string") return value;
        if (value && typeof value.active === "string") return value.active;
        if (value && typeof value.id === "string") return value.id;
      } catch (error) {
        // No locale service: fall through to the document language.
      }
      // The locale service points <html lang> at the active locale, so the
      // document is a real second source (and it is already set at boot).
      try {
        if (typeof document !== "undefined" && typeof document.documentElement.lang === "string"
          && document.documentElement.lang !== "") {
          return document.documentElement.lang;
        }
      } catch (error) {
        // No document: fall through to the default.
      }
      return "hu";
    }

    /** Whether one locale id names Hungarian ("hu", "hu-HU"; never "en"). */
    function isHungarianLocaleId(id) {
      return String(id).toLowerCase().indexOf("hu") === 0;
    }

    /** One-line description of a remembered rule's tool scope. */
    function approvalRuleScopeText(rule, t) {
      if (rule === null || rule === undefined) return t("approvalRuleEveryTool");
      if (!Array.isArray(rule.tools) || rule.tools.length === 0) return t("approvalRuleEveryTool");
      return t("approvalRuleTools", { tools: rule.tools.join(", ") });
    }

    /** The parsed arguments of the tool call an approval is about, when there are any. */
    function approvalCallArgsOf(snapshot, callId) {
      if (callId === undefined || snapshot === null || snapshot === undefined) return null;
      if (snapshot.nodes === undefined || typeof snapshot.nodes.values !== "function") return null;
      var nodes = snapshot.nodes.values();
      for (var step = nodes.next(); step.done !== true; step = nodes.next()) {
        var node = step.value;
        var root = node && node.kind === "tool-call" && node.data ? node.data.root : undefined;
        if (root === undefined || root === null || root.callId !== callId) continue;
        if ("kind" in root) return null;
        try {
          var args = JSON.parse(root.argsRaw);
          return args !== null && typeof args === "object" ? args : null;
        } catch (error) {
          return null;
        }
      }
      return null;
    }

    /** The command text of the tool call an approval is about, when there is one. */
    function approvalCommandOf(snapshot, callId) {
      var args = approvalCallArgsOf(snapshot, callId);
      if (args === null) return null;
      return typeof args.command === "string" ? args.command : null;
    }

    /**
     * The filesystem target of the tool call an approval is about, when it names
     * one.
     *
     * This mirrors the host's `APPROVAL_PATH_KEYS` order: the folder/file buttons
     * are only offered when BOTH halves agree that the call names a path, and the
     * host re-derives it from the session log before it stores anything.
     */
    var APPROVAL_PATH_ARG_KEYS = ["file_path", "path", "filePath", "target_file", "notebook_path", "directory", "dir"];

    function approvalPathOf(snapshot, callId) {
      var args = approvalCallArgsOf(snapshot, callId);
      if (args === null) return null;
      for (var index = 0; index < APPROVAL_PATH_ARG_KEYS.length; index += 1) {
        var value = args[APPROVAL_PATH_ARG_KEYS[index]];
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
      return null;
    }

    /** The folder a path lives in (display only: the host derives the stored one). */
    function approvalFolderOf(path) {
      var text = String(path === null || path === undefined ? "" : path).trim();
      if (text === "") return null;
      var cut = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
      if (cut <= 0) return text;
      return text.slice(0, cut);
    }

    /** The last segment of a path: the label on the folder/file buttons. */
    function approvalNameOf(path) {
      var text = String(path === null || path === undefined ? "" : path).trim();
      if (text === "") return "";
      var cut = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
      var name = cut < 0 ? text : text.slice(cut + 1);
      if (name === "") return text;
      return name.length > 28 ? name.slice(0, 27) + "…" : name;
    }

    /**
     * One line describing what a remembered rule narrows to beyond its type.
     *
     * @returns the location/session line, or null for a plain type-wide rule.
     */
    function approvalRuleScopeDetail(rule, t) {
      if (rule === null || rule === undefined) return null;
      var lines = [];
      if (rule.sessionScoped === true) lines.push(t("approvalRuleSession"));
      if (typeof rule.pathScope === "string" && rule.pathScope !== "") {
        lines.push(rule.pathKind === "file"
          ? t("approvalRulePathFile", { path: rule.pathScope })
          : t("approvalRulePathDir", { path: rule.pathScope }));
      }
      return lines.length === 0 ? null : lines.join(" · ");
    }

    /**
     * One card button.
     *
     * The shell's own Button primitive is used when it is reachable from this
     * module graph, so the card matches the built-in prompt; without it the
     * plugin's own class keeps the card usable instead of failing to render.
     */
    function ApprovalButton(props) {
      if (primitives !== null && typeof primitives.Button === "function") {
        return jsx.jsx(primitives.Button, {
          variant: props.variant,
          disabled: props.disabled === true,
          title: props.title,
          onClick: props.onClick,
          children: props.children
        });
      }
      return jsx.jsx("button", {
        type: "button",
        title: props.title,
        disabled: props.disabled === true,
        onClick: props.onClick,
        className: props.variant === "primary" ? "uix-appr-btn uix-appr-btn-primary" : "uix-appr-btn",
        children: props.children
      });
    }

    /**
     * The approval card: the built-in prompt plus remembered consent.
     *
     * A chain cell keeps ONE component instance across elections — the outlet
     * keys the boundary by entry identity, not by the matched value — so the
     * stateful flow lives in an inner component keyed by the pending request.
     * Without that key the second approval of a session would inherit the
     * first one's "already answered" state and its derived type.
     *
     * `matched` is the pending interaction the shell elected into the composer
     * chain: the same object the built-in panel renders, whose `answer(outcome)`
     * settles the waiting host request.
     */
    function ApprovalCard(props) {
      var pending = props.matched;
      var key = pending && pending.key !== undefined ? pending.key : "approval";
      return jsx.jsx(ApprovalGuard, {
        t: props.t,
        locale: props.locale,
        useChat: props.useChat,
        pending: pending
      }, key);
    }

    /**
     * Error boundary for the approval card.
     *
     * This card is elected AHEAD of the built-in one, so a crash inside it would
     * leave the session unable to answer the waiting request at all: a chain
     * entry is never abdicated, so the composer keeps serving the crashed card.
     * The boundary therefore falls back to the two answers the built-in panel
     * offers, which is exactly enough to unblock the tool.
     */
    class ApprovalGuard extends react.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error: error };
      }

      componentDidCatch(error, info) {
        reportToHost("approval card crashed",
          String(error && error.stack ? error.stack : error) + " :: " + String(info && info.componentStack ? info.componentStack : ""));
      }

      render() {
        if (this.state.error !== null) {
          return jsx.jsx(ApprovalFallback, { t: this.props.t, pending: this.props.pending });
        }
        return jsx.jsx(ApprovalFlow, {
          t: this.props.t,
          locale: this.props.locale,
          useChat: this.props.useChat,
          pending: this.props.pending
        });
      }
    }

    /** The minimal card shown when the full one crashes: reject or allow once. */
    function ApprovalFallback(props) {
      var t = typeof props.t === "function" ? props.t : function (key) { return key; };
      var pending = props.pending;
      var answeredState = react.useState(false);
      var answered = answeredState[0];
      var setAnswered = answeredState[1];

      function answer(outcome) {
        setAnswered(true);
        try {
          pending.answer(outcome).catch(function () { setAnswered(false); });
        } catch (error) {
          setAnswered(false);
        }
      }

      var toolName = pending && typeof pending.toolName === "string" ? pending.toolName : "";
      return jsx.jsx("div", {
        className: "uix-appr-root",
        "data-dsh-ui-extras": "approval-card-fallback",
        children: jsx.jsxs("div", {
          className: "uix-appr-card",
          children: [
            jsx.jsxs("div", {
              className: "uix-appr-strip",
              children: [jsx.jsx("span", { className: "uix-appr-dot" }), t("approvalWaitTitle")]
            }),
            jsx.jsx("div", {
              className: "uix-appr-body",
              children: jsx.jsx("div", { className: "uix-appr-headline", children: t("approvalHeadline", { tool: toolName }) })
            }),
            jsx.jsxs("div", {
              className: "uix-appr-actions",
              children: [
                jsx.jsx(ApprovalButton, {
                  variant: "outline",
                  disabled: answered,
                  onClick: function () { answer("rejected"); },
                  children: t("approvalReject")
                }),
                jsx.jsx(ApprovalButton, {
                  variant: "primary",
                  disabled: answered,
                  onClick: function () { answer("allowed-once"); },
                  children: t("approvalAllowOnce")
                })
              ]
            })
          ]
        })
      });
    }

    /**
     * One pending approval's card, mounted fresh per request.
     *
     * The two "remember" buttons answer exactly as "allow once" does — the
     * user's press is consent for THIS action — and additionally store the
     * approval type on the host, which is what makes the host skip the prompt
     * from then on.
     */
    function ApprovalFlow(props) {
      var t = typeof props.t === "function" ? props.t : function (key) { return key; };
      var pending = props.pending;

      var answeredState = react.useState(false);
      var answered = answeredState[0];
      var setAnswered = answeredState[1];

      var typeState = react.useState(null);
      var type = typeState[0];
      var setType = typeState[1];

      // `null` while the host has not answered yet; `false` when this
      // composition has no approval store (the remember buttons are then not
      // offered at all, instead of failing on press).
      var hostState = react.useState(null);
      var hostReady = hostState[0];
      var setHostReady = hostState[1];

      var statusState = react.useState(null);
      var status = statusState[0];
      var setStatus = statusState[1];

      var isHungarian = isHungarianLocaleId(activeLocaleId(props.locale));

      // The pending call's own data: the command line for the card body, and the
      // path the folder/file buttons would narrow to. Both come from the same
      // tool-call snapshot the host reads out of the session log, so the buttons
      // can never promise a location the host would not derive.
      var command = null;
      var callPath = null;
      try {
        if (typeof props.useChat === "function" && pending && pending.callId !== undefined) {
          var callId = pending.callId;
          command = props.useChat(function (snapshot) { return approvalCommandOf(snapshot, callId); });
          callPath = props.useChat(function (snapshot) { return approvalPathOf(snapshot, callId); });
        }
      } catch (error) {
        command = null;
        callPath = null;
      }

      // `PendingApproval.sessionId` — the session that owns this request. A
      // session-scoped grant is keyed on it, so it can never leak into another
      // conversation's waterfall.
      var sessionId = pending && typeof pending.sessionId === "string" ? pending.sessionId : "";

      var pendingKey = pending && pending.key !== undefined ? pending.key : "";
      var toolName = pending && typeof pending.toolName === "string" ? pending.toolName : "";
      var reason = pending && typeof pending.reason === "string" ? pending.reason : "";

      // One read of the derived TYPE per pending request: it names what a
      // "remember" press would store, and it is the host that derives it, so the
      // browser never guesses what a rule covers.
      react.useEffect(function () {
        var cancelled = false;
        if (pendingKey === "") {
          setHostReady(false);
          return undefined;
        }
        fetch(APPROVALS_ROUTE + "?toolName=" + encodeURIComponent(toolName) + "&reason=" + encodeURIComponent(reason), {
          headers: { Accept: "application/json" }
        })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (cancelled) return;
            if (body && body.ok === true) {
              setType(body.type ?? null);
              setHostReady(true);
            } else {
              setHostReady(false);
            }
          })
          .catch(function (error) {
            if (cancelled) return;
            setHostReady(false);
            reportToHost("approval type", "failed: " + String(error && error.message ? error.message : error));
          });
        return function () { cancelled = true; };
      }, [pendingKey]);

      /** Settle the waiting request with one outcome. */
      function answer(outcome) {
        setAnswered(true);
        pending.answer(outcome).catch(function () {
          setAnswered(false);
          setStatus(t("approvalWriteFailed"));
        });
      }

      /** The one-shot grant: exactly what the built-in card's primary button does. */
      function allowOnce() {
        answer("allowed-once");
      }

      /**
       * Remember this approval type on the host, then answer the pending
       * request: the user's press is consent for THIS action too, so the card
       * must not leave the tool waiting for a second decision.
       *
       * @param scope - `session` | `tool` | `all` | `path-dir` | `path-file`.
       * @param extraPath - the path the location scopes narrow to (ignored by the
       *   others); the host normalizes it and stores what it derived.
       */
      function remember(scope, extraPath) {
        setStatus(t("approvalRemembering"));
        var payload = { action: "remember", toolName: toolName, reason: reason, scope: scope };
        if (typeof extraPath === "string" && extraPath !== "") payload.path = extraPath;
        if (scope === "session" && sessionId !== "") payload.session = sessionId;
        fetch(APPROVALS_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) {
              throw new Error(body && body.error ? String(body.error) : "?");
            }
            setStatus(t("approvalRemembered"));
            answer("allowed-once");
          })
          .catch(function (error) {
            setStatus(t("approvalWriteFailed") + " " + String(error && error.message ? error.message : error));
          });
      }

      var typeLabel = null;
      if (type !== null && type !== undefined) {
        typeLabel = isHungarian ? type.labelHu : type.labelEn;
      }
      var headline = type !== null && type !== undefined && type.kind === "sandbox-escalation"
        ? t("approvalHeadlineEscalation", { tool: toolName })
        : t("approvalHeadline", { tool: toolName });

      // The asker's own words, shown whenever the host could not name the type:
      // without a reachable store the card must still say WHY it asks, exactly
      // as the built-in panel does with the raw reason.
      var reasonLine = type !== null && type !== undefined
        ? (type.justification === "" ? null : type.justification)
        : (reason.trim() === "" ? null : reason.slice(0, 400));

      return jsx.jsx("div", {
        className: "uix-appr-root",
        "data-dsh-ui-extras": "approval-card",
        "data-approval-key": pendingKey,
        children: jsx.jsxs("div", {
          className: "uix-appr-card",
          children: [
            jsx.jsxs("div", {
              className: "uix-appr-strip",
              children: [
                jsx.jsx("span", { className: "uix-appr-dot" }),
                t("approvalWaitTitle")
              ]
            }),
            jsx.jsxs("div", {
              className: "uix-appr-body",
              tabIndex: 0,
              role: "group",
              "aria-label": t("approvalWaitTitle"),
              children: [
                jsx.jsx("div", { className: "uix-appr-headline", children: headline }),
                typeLabel !== null
                  ? jsx.jsx("div", { className: "uix-appr-type", children: t("approvalTypeLine", { type: typeLabel }) })
                  : null,
                reasonLine !== null
                  ? jsx.jsx("div", { className: "uix-appr-line", children: t("approvalReasonLine", { reason: reasonLine }) })
                  : null,
                callPath !== null && callPath !== undefined && callPath !== ""
                  ? jsx.jsx("div", { className: "uix-appr-line", children: t("approvalPathLine", { path: callPath }) })
                  : null,
                command !== null && command !== undefined && command !== ""
                  ? jsx.jsxs("div", {
                    children: [
                      jsx.jsx("div", { className: "uix-appr-line", children: t("approvalCommandLine") }),
                      jsx.jsx("div", { className: "uix-appr-command", children: command })
                    ]
                  })
                  : null
              ]
            }),
            jsx.jsxs("div", {
              className: "uix-appr-actions",
              children: [
                status !== null ? jsx.jsx("span", { className: "uix-appr-status", children: status }) : null,
                hostReady === true
                  ? jsx.jsx("span", { className: "uix-appr-hint", children: t("approvalRememberHint") })
                  : null,
                jsx.jsx(ApprovalButton, {
                  variant: "outline",
                  disabled: answered,
                  title: t("approvalRejectHint"),
                  onClick: function () { answer("rejected"); },
                  children: t("approvalReject")
                }),
                // The narrowest answer first: this conversation, then the
                // location, then the tool, and only then every tool. The card
                // reads left to right from "just this conversation" to
                // "everything, forever".
                hostReady === true && sessionId !== ""
                  ? jsx.jsx(ApprovalButton, {
                    variant: "outline",
                    disabled: answered,
                    title: t("approvalRememberSessionHint"),
                    onClick: function () { remember("session"); },
                    children: t("approvalRememberSession")
                  })
                  : null,
                hostReady === true && callPath !== null && callPath !== undefined && callPath !== ""
                  && type !== null && type !== undefined && type.scopes.indexOf("path-dir") >= 0
                  ? jsx.jsx(ApprovalButton, {
                    variant: "outline",
                    disabled: answered,
                    title: t("approvalRememberDirHint", { tool: toolName, path: approvalFolderOf(callPath) }),
                    onClick: function () { remember("path-dir", callPath); },
                    children: t("approvalRememberDir", { name: approvalNameOf(approvalFolderOf(callPath)) })
                  })
                  : null,
                hostReady === true && callPath !== null && callPath !== undefined && callPath !== ""
                  && type !== null && type !== undefined && type.scopes.indexOf("path-file") >= 0
                  ? jsx.jsx(ApprovalButton, {
                    variant: "outline",
                    disabled: answered,
                    title: t("approvalRememberFileHint", { tool: toolName, path: callPath }),
                    onClick: function () { remember("path-file", callPath); },
                    children: t("approvalRememberFile", { name: approvalNameOf(callPath) })
                  })
                  : null,
                hostReady === true
                  ? jsx.jsx(ApprovalButton, {
                    variant: "outline",
                    disabled: answered,
                    title: t("approvalRememberToolHint", { tool: toolName }),
                    onClick: function () { remember("tool"); },
                    children: t("approvalRememberTool", { tool: toolName })
                  })
                  : null,
                hostReady === true && type !== null && type !== undefined && type.scopes.indexOf("all") >= 0
                  ? jsx.jsx(ApprovalButton, {
                    variant: "outline",
                    disabled: answered,
                    title: t("approvalRememberAllHint"),
                    onClick: function () { remember("all"); },
                    children: t("approvalRememberAll")
                  })
                  : null,
                jsx.jsx(ApprovalButton, {
                  variant: "primary",
                  disabled: answered,
                  title: t("approvalAllowOnceHint"),
                  onClick: function () { allowOnce(); },
                  children: t("approvalAllowOnce")
                })
              ]
            })
          ]
        })
      });
    }

    /**
     * The remembered-approval panel behind the 🛡 corner button: which types the
     * host answers without asking, and what it answered recently.
     */
    function PermissionsPanel(props) {
      var t = typeof props.t === "function" ? props.t : function (key) { return key; };
      // The stored rule carries both labels; the panel shows the one matching
      // the language on screen, exactly like the card's type line.
      var isHungarian = isHungarianLocaleId(activeLocaleId(props.locale));
      var stateResult = react.useState({ status: "loading", rules: [], log: [], error: null });
      var state = stateResult[0];
      var setState = stateResult[1];

      function load() {
        fetch(APPROVALS_ROUTE, { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) throw new Error(body && body.error ? String(body.error) : "?");
            setState({
              status: "ready",
              rules: Array.isArray(body.rules) ? body.rules : [],
              log: Array.isArray(body.log) ? body.log : [],
              error: null
            });
          })
          .catch(function (error) {
            setState({
              status: "error",
              rules: [],
              log: [],
              error: String(error && error.message ? error.message : error)
            });
          });
      }

      react.useEffect(function () {
        load();
      }, []);

      /** One write against the store; the answer is the new rule list. */
      function act(body) {
        fetch(APPROVALS_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body)
        })
          .then(function (response) { return response.json(); })
          .then(function (answer) {
            if (!answer || answer.ok !== true) throw new Error(answer && answer.error ? String(answer.error) : "?");
            load();
          })
          .catch(function (error) {
            setState({
              status: "error",
              rules: state.rules,
              log: state.log,
              error: String(error && error.message ? error.message : error)
            });
          });
      }

      var smallButton = {
        border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))",
        borderRadius: "7px",
        background: "var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.06))",
        color: "inherit",
        cursor: "pointer",
        font: "inherit",
        padding: "1px 8px"
      };

      return jsx.jsxs("div", {
        "data-dsh-ui-extras": "permissions-panel",
        style: {
          position: "fixed",
          top: "56px",
          right: "12px",
          zIndex: 700,
          maxHeight: "calc(100vh - 220px)",
          width: "min(620px, 94vw)",
          maxHeight: "70vh",
          overflowY: "auto",
          padding: "10px 12px",
          border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))",
          borderRadius: "10px",
          background: "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.98))",
          color: "var(--dsw-alias-label-primary, #e8eaed)",
          boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
          fontSize: "12px",
          lineHeight: "18px",
          textAlign: "left"
        },
        children: [
          jsx.jsxs("div", {
            style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" },
            children: [
              jsx.jsx("strong", { children: t("approvalPermissionsTitle") }),
              jsx.jsxs("span", { style: { display: "inline-flex", gap: "6px", alignItems: "center" }, children: [
                jsx.jsx("button", { type: "button", onClick: load, style: smallButton, children: "⟳ " + t("approvalRefresh") }),
                jsx.jsx("button", {
                  type: "button",
                  title: t("approvalClearAllHint"),
                  onClick: function () { act({ action: "clear" }); },
                  style: smallButton,
                  children: "🗑 " + t("approvalClearAll")
                }),
                jsx.jsx("button", {
                  type: "button",
                  onClick: props.onClose,
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                  children: "✕"
                })
              ] })
            ]
          }),
          jsx.jsx("div", { style: { opacity: 0.72, marginBottom: "8px" }, children: t("approvalPermissionsHint") }),
          state.status === "loading" ? jsx.jsx("div", { children: t("balanceLoading") }) : null,
          state.status === "error"
            ? jsx.jsx("div", { style: { color: "#fca5a5" }, children: t("approvalLoadFailed") + " " + state.error })
            : null,
          state.status !== "loading" && state.rules.length === 0
            ? jsx.jsx("div", { style: { opacity: 0.8 }, children: t("approvalNoRules") })
            : null,
          state.rules.map(function (rule) {
            var scopeDetail = approvalRuleScopeDetail(rule, t);
            return jsx.jsxs("div", {
              key: rule.id,
              "data-dsh-ui-extras": "permission-rule",
              style: {
                border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.12))",
                borderRadius: "8px",
                padding: "6px 8px",
                marginBottom: "6px",
                display: "flex",
                gap: "8px",
                alignItems: "flex-start",
                justifyContent: "space-between"
              },
              children: [
                jsx.jsxs("div", { style: { minWidth: 0 }, children: [
                  jsx.jsx("div", {
                    style: { fontWeight: 600 },
                    children: (rule.sessionScoped === true ? "⏳ " : "") + (isHungarian ? rule.labelHu : rule.labelEn)
                  }),
                  jsx.jsx("div", { style: { opacity: 0.7 }, children: approvalRuleScopeText(rule, t) }),
                  scopeDetail !== null
                    ? jsx.jsx("div", {
                      style: { opacity: 0.8, color: "var(--dsw-alias-state-warn-primary, #ffc400)" },
                      children: scopeDetail
                    })
                    : null,
                  jsx.jsx("div", {
                    style: { opacity: 0.6 },
                    children: t("approvalRuleUsed", { count: String(Number(rule.hits) || 0) })
                      + " · " + t("approvalRuleCreated", { date: String(rule.createdAt ?? "").slice(0, 16).replace("T", " ") })
                  }),
                  rule.note ? jsx.jsx("div", { style: { opacity: 0.6 }, children: rule.note }) : null
                ] }),
                jsx.jsx("button", {
                  type: "button",
                  onClick: function () { act({ action: "forget", id: rule.id }); },
                  style: smallButton,
                  children: t("approvalRevoke")
                })
              ]
            });
          }),
          jsx.jsxs("div", { style: { marginTop: "8px" }, children: [
            jsx.jsxs("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" }, children: [
              jsx.jsx("strong", { children: t("approvalLogTitle") }),
              jsx.jsx("button", { type: "button", onClick: function () { act({ action: "clear-log" }); }, style: smallButton, children: t("approvalClearLog") })
            ] }),
            state.log.length === 0
              ? jsx.jsx("div", { style: { opacity: 0.7 }, children: t("approvalNoLog") })
              : jsx.jsx("ul", {
                style: { margin: "4px 0 0", paddingLeft: "18px", opacity: 0.8 },
                children: state.log.map(function (entry, index) {
                  return jsx.jsx("li", {
                    children: String(entry.at ?? "").slice(0, 19).replace("T", " ")
                      + " — " + String(entry.event ?? "") + ": " + String(entry.label ?? entry.key ?? "")
                      + (entry.toolName ? " (" + String(entry.toolName) + ")" : "")
                  }, index);
                })
              })
          ] })
        ]
      });
    }

    /**
     * A nyitott git panel, illetve az őt nyitó ⎇ gomb jelölője.
     *
     * Eddig a panelt CSAK a ⎇ ikon (vagy a ✕) zárta be, ezért a chat
     * használatához mindig vissza kellett kattintani az ikonra. A "mellé
     * kattintás bezár" viselkedéshez el kell tudni dönteni, hogy a kattintás a
     * panelen BELÜLRE vagy KÍVÜLRE esett; ez a két jelölő teszi ezt lehetővé.
     * A gomb jelölése azért kell, mert a pointerdown lezárná a panelt, majd a
     * gomb kattintása — a friss állapottal — azonnal újra kinyitná.
     */
    var GIT_PANEL_MARK = "git-panel";
    var GIT_TOGGLE_MARK = "git-toggle";

    /**
     * Egy sor a fogaskerék-panelben: ikon + felirat, kattintható.
     */
    function toolRow(icon, label, action, disabled) {
      return jsx.jsx("button", {
        type: "button",
        title: label,
        disabled: disabled === true,
        onClick: action,
        style: {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          width: "100%",
          padding: "6px 8px",
          borderRadius: "6px",
          border: "1px solid transparent",
          background: "transparent",
          color: "inherit",
          font: "inherit",
          fontSize: "12px",
          textAlign: "left",
          cursor: disabled === true ? "default" : "pointer",
          opacity: disabled === true ? 0.5 : 1
        },
        children: [
          jsx.jsx("span", { style: { width: "16px", textAlign: "center" }, children: icon }),
          jsx.jsx("span", { children: label })
        ]
      });
    }

    /** Compact icon button used by the corner controls. */
    function CornerButton(props) {
      var hoverState = react.useState(false);
      var hovered = hoverState[0];
      var setHovered = hoverState[1];
      // `disabled` keeps the button on screen but inert: a control that
      // disappears cannot be used to get out of a stuck state.
      var disabled = props.disabled === true;
      var attrs = {
        type: "button",
        title: props.title,
        "aria-label": props.title,
        disabled: disabled,
        onClick: props.onClick,
        onMouseEnter: function () { if (!disabled) setHovered(true); },
        onMouseLeave: function () { setHovered(false); },
        style: {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "4px",
          height: "26px",
          minWidth: "26px",
          padding: "0 6px",
          border: "1px solid " + (props.active === true
            ? "var(--dsw-alias-border-l4, rgba(255,255,255,0.55))"
            : hovered ? "var(--dsw-alias-border-l3, rgba(255,255,255,0.28))" : "var(--dsw-alias-border-l2, rgba(255,255,255,0.14))"),
          borderRadius: "7px",
          background: props.active === true
            ? "var(--dsw-alias-interactive-bg-active, rgba(255,255,255,0.16))"
            : hovered ? "var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.07))" : "transparent",
          color: "inherit",
          font: "inherit",
          fontSize: "12px",
          lineHeight: "1",
          opacity: disabled ? 0.45 : 1,
          cursor: disabled ? "not-allowed" : "pointer"
        },
        children: [
          jsx.jsx("span", { "aria-hidden": "true", children: props.icon }),
          props.text ? jsx.jsx("span", { children: props.text }) : null
        ]
      };
      // Csak a jelölést kérő gombok kapnak `data-` attribútumot; a többi
      // gomb kimenete változatlan marad.
      if (typeof props.dataName === "string" && props.dataName.length > 0) {
        attrs["data-dsh-ui-extras"] = props.dataName;
      }
      return jsx.jsx("button", attrs);
    }

    /**
     * Corner controls beside the open-in-app icons: one button switches the
     * interface language (Hungarian is added to the catalog, because the
     * shipped selector only offers Chinese and English), the other switches
     * between dark and light appearance. Both carry a tooltip and a glyph.
     */
    function CornerControls(props) {
      var t = typeof props.t === "function" ? props.t : function (key) { return key; };
      // Two registrations render these controls: the regular one in the session
      // header (which the framework does not render at all in a blank session)
      // and the hero one in the composer's input dock, which exists in both
      // phases and hides itself as soon as the session turns active.
      var phase = useConversationPhase();
      var heroVariant = props.heroVariant === true;

      // The ACTIVE LOCALE ID, never the raw snapshot: `getLocale()` answers
      // `{ active, locales, revision }`, so the earlier `String(locale)` read
      // "[object Object]" and the button started on the "switch to Hungarian"
      // branch while Hungarian was already on screen — it only looked right
      // after a click had stored an id string in this state.
      var localeState = react.useState(function () { return activeLocaleId(props.locale); });
      var localeId = localeState[0];
      var setLocaleId = localeState[1];

      // Read the resolved theme through getTheme(): the theme service keeps no
      // public `preference` field, so reading one returned undefined and the
      // button stayed stuck on the "switch to light" branch forever.
      function readTheme() {
        try {
          var snapshot = props.theme.getTheme();
          if (snapshot && typeof snapshot.preference === "string") return snapshot.preference;
          if (snapshot && typeof snapshot.id === "string") return snapshot.id;
        } catch (e) { }
        return "dark";
      }

      var themeState = react.useState(readTheme);
      var themePreference = themeState[0];
      var setThemePreference = themeState[1];

      var panelState = react.useState(false);
      var panelOpen = panelState[0];
      var setPanelOpen = panelState[1];

      var sshState = react.useState(false);
      var sshOpen = sshState[0];
      var setSshOpen = sshState[1];

      var cmdState = react.useState(false);
      var cmdOpen = cmdState[0];
      var setCmdOpen = cmdState[1];

      var permState = react.useState(false);
      var permOpen = permState[0];
      var setPermOpen = permState[1];

      // A FOGASKERÉK-panel: a karbantartó gombok egy ikon mögé vonva.
      var toolsState = react.useState(false);
      var toolsOpen = toolsState[0];
      var setToolsOpen = toolsState[1];

      /**
       * A git panel "mellé kattintásra bezár" viselkedése.
       *
       * A panel a fejléc alatti úszó panel; eddig CSAK a ⎇ ikon vagy a ✕
       * zárta be, ezért a chat használata előtt mindig vissza kellett
       * kattintani az ikonra. Mostantól a panelen KÍVÜLRE kattintás (a chat
       * bemenete, egy üzenet, a fejléc bármely más gombja) bezárja.
       *
       * MIÉRT `pointerdown`, és miért CAPTURE fázisban: így a panel már a
       * kattintás lefutása ELŐTT eltűnik, és a kattintás a mögötte lévő
       * felületet éri el (pl. a chat bemenete fókuszál), nem egy eltűnő
       * panelre vár.
       *
       * MIÉRT `composedPath()`: shadow DOM esetén az esemény `target`-je a
       * host elem lenne, a `closest()` pedig a belső csomópontokat nem
       * látná — a panelen belüli kattintás így "kívülnek" látszana.
       *
       * MIÉRT marad ki a ⎇ gomb: a pointerdown lezárná a panelt, majd a gomb
       * kattintása (a friss állapottal) azonnal újra kinyitná, tehát a gomb
       * használhatatlannak tűnne.
       *
       * Az ESC ugyanezt teszi: a panel popover, nem külön képernyő.
       */
      react.useEffect(function () {
        if (!panelOpen) return undefined;

        /** A kattintás útvonala: composedPath, vagy a target szülei. */
        function pointerPath(event) {
          var path = typeof event.composedPath === "function" ? event.composedPath() : null;
          if (path && path.length > 0) return path;
          var nodes = [];
          var node = event.target;
          while (node) {
            nodes.push(node);
            node = node.parentNode;
          }
          return nodes;
        }

        /** Igaz, ha a csomópont a git panelhez (vagy a nyitó gombjához) tartozik. */
        function belongsToGitPanel(node) {
          if (!node || node.nodeType !== 1 || typeof node.getAttribute !== "function") return false;
          var mark = node.getAttribute("data-dsh-ui-extras");
          if (mark === GIT_PANEL_MARK || mark === GIT_TOGGLE_MARK) return true;
          // Egy összeomlott panel hibadoboza ugyanoda rajzolódik; abból a
          // dobozból olvasni és másolni kell tudni, ezért az sem "kívül".
          return mark === "panel-error" && node.getAttribute("data-dsh-ui-extras-owner") === "git";
        }

        function onPointerDown(event) {
          var path = pointerPath(event);
          for (var i = 0; i < path.length; i++) {
            if (belongsToGitPanel(path[i])) return;
          }
          setPanelOpen(false);
        }

        function onKeyDown(event) {
          if (event.key === "Escape" || event.key === "Esc") setPanelOpen(false);
        }

        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);
        return function () {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("keydown", onKeyDown, true);
        };
      }, [panelOpen]);

      // Visible feedback for the restart / deploy buttons, so pressing them is
      // never a silent no-op.
      var statusState = react.useState(null);
      var status = statusState[0];
      var setStatus = statusState[1];

      react.useEffect(function () {
        try {
          return props.locale.subscribe(function () {
            // Re-derive the id: a switch, a late language pack or a settings
            // adoption all arrive as a new snapshot.
            try { setLocaleId(activeLocaleId(props.locale)); } catch (e) { }
          });
        } catch (e) {
          return undefined;
        }
      }, []);

      var isHungarian = isHungarianLocaleId(localeId);
      var isDark = themePreference !== "light";

      function switchLanguage(target) {
        try {
          props.locale.setLocale(target);
          // Immediate feedback with the id we asked for; the service's own
          // notification then confirms it.
          setLocaleId(target);
        } catch (error) {
          console.error("[dsh-ui-extras] language switch failed:", error);
        }
      }

      function switchTheme() {
        var next = isDark ? "light" : "dark";
        try {
          // The theme service persists the preference itself, but only through
          // setTheme(id): that is the write entry which also reaches the host
          // settings. (setPreference exists on the internal runtime and is
          // overwritten as soon as the host settings sync, which is why the
          // toggle appeared to do nothing.)
          if (typeof props.theme.setTheme === "function") {
            props.theme.setTheme(next);
          } else if (typeof props.theme.setPreference === "function") {
            props.theme.setPreference(next);
          }
          setThemePreference(next);
          syncRobotPanelTheme(next);
        } catch (error) {
          console.error("[dsh-ui-extras] theme switch failed:", error);
        }
      }

      /**
       * A robot panel (a 4180-as port) KÜLÖN originen fut, ezért nem látja ezt a
       * témabeállítást — a saját localStorage-ához nem férünk hozzá. Ezért a
       * HOSTON át értesítjük (szerver-szerver hívás, nem ütközik CORS-ba), így a
       * 4. felület is egyszerre vált a többivel.
       */
      function syncRobotPanelTheme(value) {
        try {
          fetchWithTimeout(
            "/ui-extras/github-action?action=theme-sync&value=" + encodeURIComponent(value),
            null,
            8000
          ).catch(function () { /* a robot panel lehet, hogy épp nem fut */ });
        } catch (error) {
          /* a szinkron nem kritikus: a DSH panelek így is váltottak */
        }
      }

      // Ha MI váltottunk, egy ideig nem hiszünk a robot panel válaszának: a
      // theme-sync POST kicsit késik, így a visszapollozás a régi értéket
      // olvasná, és egy pillanatra visszapattanna a téma (villogás).
      //
      // 6 másodperc: a panel 2 másodpercenként követi a szervert, tehát ennyi
      // bőven elég az átfutásra — a 15 másodperc viszont már a VISSZIRÁNYT is
      // blokkolta, ezért a felhasználó úgy látta, hogy a panel gombja nem hat.
      var themeSyncHoldRef = react.useRef(0);
      var THEME_SYNC_HOLD_MS = 6000;

      // Induláskor is szinkronizálunk, hogy a robot panel a MOSTANI témával
      // töltődjön — különben az első váltásig a mentett értékén maradna.
      react.useEffect(function () {
        if (typeof themePreference === "string" && themePreference.length > 0) {
          themeSyncHoldRef.current = Date.now();
          syncRobotPanelTheme(themePreference === "light" ? "light" : "dark");
        }
      }, [themePreference]);

      // A másik irány: a robot panel saját témagombja is hasson a DSH panelekre.
      //
      // MIÉRT ILYEN SŰRŰN (2 mp): a robot panel a saját gombjára AZONNAL vált, a
      // DSH viszont csak a következő lekérdezéskor értesül. 10 másodperccel a
      // felhasználó úgy látta, hogy „csak a robot panelt kapcsolja" — pedig a
      // szinkron működött, csak késve. A 2 mp alatt a váltás együtt mozog.
      // A láthatatlan (minimalizált) lapot nem terheljük.
      react.useEffect(function () {
        var timer = setInterval(function () {
          if (Date.now() - themeSyncHoldRef.current < THEME_SYNC_HOLD_MS) return;
          try {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          } catch (error) { }
          fetchWithTimeout("/ui-extras/github-action?action=robot-theme", null, 6000)
            .then(function (response) { return response.json(); })
            .then(function (body) {
              if (!body || body.ok !== true || !body.theme) return;
              var current = isDark ? "dark" : "light";
              if (body.theme === current) return;
              try {
                themeSyncHoldRef.current = Date.now();
                if (typeof props.theme.setTheme === "function") props.theme.setTheme(body.theme);
                else if (typeof props.theme.setPreference === "function") props.theme.setPreference(body.theme);
                setThemePreference(body.theme);
              } catch (error) {
                /* a szinkron nem kritikus */
              }
            })
            .catch(function () { /* a robot panel lehet, hogy épp nem fut */ });
        }, 2000);
        return function () { clearInterval(timer); };
      }, [isDark]);

      function refreshPage() {
        try {
          window.location.reload();
        } catch (error) {
          console.error("[dsh-ui-extras] reload failed:", error);
        }
      }

      /**
       * fetch() with a deadline. Without one a request issued just before the
       * server dies never settles at all — the browser keeps the socket open
       * waiting for a reply that cannot come — which is exactly how the restart
       * button used to leave the interface spinning forever.
       */
      function fetchWithTimeout(url, options, timeoutMs) {
        var controller = typeof AbortController === "function" ? new AbortController() : null;
        var timer = null;
        if (controller) {
          timer = setTimeout(function () {
            try { controller.abort(); } catch (error) { }
          }, timeoutMs);
        }
        var init = { headers: { Accept: "application/json" } };
        if (options) Object.keys(options).forEach(function (k) { init[k] = options[k]; });
        if (controller) init.signal = controller.signal;
        return fetch(url, init).then(function (response) {
          if (timer !== null) clearTimeout(timer);
          return response;
        }, function (error) {
          if (timer !== null) clearTimeout(timer);
          throw error;
        });
      }

      // Exposed to the connection watchdog below, which lives outside this
      // component but must navigate the same way when the server was replaced.
      serverRecovery = { fetchWithTimeout: fetchWithTimeout, reloadWhenServerIsBack: reloadWhenServerIsBack };

      /**
       * Navigate onto the freshest sign-in URL and reload.
       *
       * A restart mints a NEW token, so reloading the current address would
       * answer 401 and the interface would stay dead. The host exposes the
       * address the restart helper saved; the page retries until the fresh
       * server answers, then reloads onto it. Reloading the CURRENT address is
       * the last resort: it still helps whenever the token happens to be valid,
       * and it costs nothing when it is not.
       *
       * Returns a promise that settles when the page is navigating away, so the
       * caller can show status until the very last moment.
       */
      function reloadWhenServerIsBack(attempts, intervalMs) {
        var attempt = 0;
        // The OLD server keeps answering until the helper kills it, and it
        // reports the SAME old address. A candidate is therefore only accepted
        // once it comes from a DIFFERENT server process (a new pid), or — when
        // the host does not report a pid — once its file stamp moved forward.
        // Without this the page would reload onto the dead token and never
        // recover.
        var baselinePid = null;
        var baselineStamp = null;
        return new Promise(function (resolve) {
          function once() {
            attempt++;
            fetchWithTimeout("/ui-extras/harness-url", { cache: "no-store" }, 5000)
              .then(function (response) { return response.json(); })
              .then(function (body) {
                if (!body || body.ok !== true || typeof body.url !== "string") return null;
                var pid = body.pid === undefined || body.pid === null ? null : String(body.pid);
                var stamp = body.modifiedAt || "";
                if (baselinePid === null) baselinePid = pid;
                if (baselineStamp === null) baselineStamp = stamp;
                var fromNewProcess = pid !== null && baselinePid !== null && pid !== baselinePid;
                var stampMoved = pid === null && stamp !== "" && baselineStamp !== "" && stamp > baselineStamp;
                if (!fromNewProcess && !stampMoved) return null;
                // A server that answers proves the new process is up; only then
                // is its token worth using.
                return fetchWithTimeout("/", { cache: "no-store" }, 5000)
                  .then(function () { return body.url; })
                  .catch(function () { return null; });
              })
              .catch(function () { return null; })
              .then(function (fresh) {
                if (fresh) {
                  if (fresh !== window.location.href) window.location.replace(fresh);
                  else window.location.reload();
                  return resolve("navigating");
                }
                if (attempt >= attempts) {
                  window.location.reload();
                  return resolve("reloading current address");
                }
                setTimeout(once, intervalMs);
                return undefined;
              });
          }
          once();
        });
      }

      /**
       * Restart the Harness server. The host answers immediately and a detached
       * helper takes the server down a moment later, so the interface is never
       * left waiting on a socket that is about to disappear.
       */
      /**
       * Restart the Harness server.
       *
       * The host answers immediately and a detached helper takes the server down
       * a moment later. No reload is issued here: the WINDOW watches the sign-in
       * token and navigates onto the fresh one by itself, which is what keeps a
       * restart from leaving the page stuck — and a reload from inside the page
       * could not do that reliably anyway, because the request that asked for the
       * restart dies with the server it restarted.
       */
      function restartHarness() {
        try {
          var port = window.location.port || "3080";
          var bin = props.dshBin || "";
          setStatus({ kind: "working", text: t("restartRunning") });
          fetchWithTimeout("/ui-extras/github-action?action=restart-node&port=" + encodeURIComponent(port) +
            "&bin=" + encodeURIComponent(bin) + "&delay=1500", null, 10000)
            .then(function (response) { return response.json(); })
            .then(function (body) {
              if (!body || body.ok !== true) {
                setStatus({ kind: "error", text: (body && body.error) || "?" });
                return;
              }
              setStatus({ kind: "done", text: t("restartStarted") });
            })
            .catch(function (error) {
              // A lost answer still means the restart is under way: the helper is
              // detached, so the window reload is what finishes the job.
              setStatus({ kind: "working", text: t("restartStarted") });
              reportToHost("restart answer lost", String(error && error.message ? error.message : error));
            });
        } catch (error) {
          console.error("[dsh-ui-extras] restart failed:", error);
        }
      }

      /**
       * Deploy from the interface: the host writes the profile patch itself (the
       * running server already owns the profile), then restarts the Harness so the
       * bundle is rebuilt.
       *
       * Deliberately reload-free: the window notices the fresh sign-in token and
       * navigates onto it, so the page does not have to guess when the new server
       * is up — and must not, because the request that asked for the restart is
       * cancelled by the restart itself.
       */
      function deployPlugin() {
        setStatus({ kind: "working", text: t("deployRunning") });
        fetchWithTimeout("/ui-extras/github-action?action=install-plugin", null, 20000)
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) {
              setStatus({ kind: "error", text: (body && body.error) || t("deployFailed") });
              return { failed: true };
            }
            setStatus({ kind: "working", text: t("deployRestarting") });
            return fetchWithTimeout(
              "/ui-extras/github-action?action=restart-node&port=" + encodeURIComponent(window.location.port || "3080") +
              "&bin=" + encodeURIComponent(props.dshBin || "") + "&delay=1500",
              null, 10000
            ).then(function (response) { return response.json(); });
          })
          .then(function (body) {
            if (body && body.failed === true) return;
            if (body && body.ok === true) setStatus({ kind: "done", text: t("deployStarted") });
          })
          .catch(function (error) {
            // The patch is written before the restart, so the deploy continues by
            // itself; the window brings the page back.
            setStatus({ kind: "working", text: t("deployRestarting") });
            reportToHost("deploy answer lost", String(error && error.message ? error.message : error));
          });
      }

      // A panel a workspace gyokeret a session cwd-jebol kapja (a kliens
      // hivatalos útja: ctx.sessions.list.byId[sessionId].cwd).
      function workspaceRoot() {
        return resolveWorkspace(props.sessions, props.sessionId, props.workspaces, hostWorkspace);
      }

      /**
       * Show the terminals: as a TAB in the right sidebar, next to the files
       * panel — the layout can dock, split and remember it.
       *
       * `openTab` needs the sidebar's seat to be mounted; before that, or in a
       * composition without the right sidebar at all, the overlay is the only way
       * to reach the terminals, so it stays as the fallback.
       */
      function openTerminal() {
        if (openTerminalTab(props.sidebarRight)) {
          // The framework resets the column to its default when the panel opens,
          // so the remembered width is re-applied here as well.
          var root = workspaceRoot();
          if (root) applyRememberedWidth(root, 20);
          setCmdOpen(false);
          return;
        }
        setCmdOpen(true);
      }

      // A running operation only DISABLES the controls. Hiding them was a trap:
      // the status could stay on "working" (a server that restarts mid-request
      // never answers), and with every button gone the only way back was a
      // keyboard reload.
      var busy = status !== null && status.kind === "working";

      // Every hook above has run: this early return is phase-only. The hero copy
      // stretches across the composer column and keeps the controls at its right
      // edge, which is where the header copy sits in an active session.
      if (!phaseServesView(heroVariant, phase)) return null;
      var rootStyle = { display: "inline-flex", alignItems: "center", gap: "6px", position: "relative" };
      if (heroVariant) {
        // Same squeeze as the statistics row: this row is a flex child of the
        // hero composer stack, so it must opt out of shrinking to keep its
        // buttons on screen.
        rootStyle.flex = "none";
        rootStyle.width = "100%";
        rootStyle.justifyContent = "flex-end";
        rootStyle.boxSizing = "border-box";
        rootStyle.padding = "2px 8px";
      }

      return jsx.jsxs("span", {
        "data-dsh-ui-extras": "corner-controls",
        "data-dsh-ui-extras-variant": heroVariant ? "hero" : "header",
        style: rootStyle,
        children: [
          // One language button at a time: it shows the ACTIVE language and
          // clicking it switches to the other one, exactly like the theme
          // button. Showing both at once was confusing.
          isHungarian
            ? jsx.jsx(CornerButton, {
              icon: "HU",
              title: t("langSwitchToEnglish"),
              active: true,
              disabled: busy,
              onClick: function () { switchLanguage("en"); }
            })
            : jsx.jsx(CornerButton, {
              icon: "EN",
              title: t("langSwitchToHungarian"),
              disabled: busy,
              onClick: function () { switchLanguage("hu"); }
            }),
          jsx.jsx(CornerButton, {
            icon: isDark ? "☾" : "☀",
            title: isDark ? t("themeSwitchToLight") : t("themeSwitchToDark"),
            disabled: busy,
            onClick: switchTheme
          }),
          // Button order: language, theme, git, ssh, terminal, refresh, restart,
          // deploy. The panels themselves are rendered after the buttons.
          jsx.jsx(CornerButton, {
            icon: "⎇",
            title: t("gitOpen"),
            // A panel "kívülre kattintás bezár" logikája e jelölő alapján
            // hagyja békén a gombot (lásd GIT_TOGGLE_MARK).
            dataName: GIT_TOGGLE_MARK,
            active: panelOpen,
            disabled: busy,
            onClick: function () { setPanelOpen(!panelOpen); }
          }),
          jsx.jsx(CornerButton, {
            icon: "🔑",
            title: t("sshOpen"),
            active: sshOpen,
            disabled: busy,
            onClick: function () { setSshOpen(!sshOpen); }
          }),
          jsx.jsx(CornerButton, {
            icon: "▶",
            title: t("cmdOpen"),
            active: cmdOpen,
            disabled: busy,
            onClick: openTerminal
          }),
          // Remembered consents: the only place a stored approval type can be
          // inspected and revoked, which is what keeps "mindig" reversible.
          jsx.jsx(CornerButton, {
            icon: "🛡",
            title: t("approvalPermissionsOpen"),
            active: permOpen,
            disabled: busy,
            onClick: function () { setPermOpen(!permOpen); }
          }),
          // ── fogaskerék: a frissítés / újraindítás / élesítés egy ikon mögött.
          // A gomb és a panel EGY `position: relative` tokban van, ezért a
          // panel a GOMBHOZ igazodik (nem az oldalhoz) — így nem takar ki
          // idegen tartalmat (mért hiba, 2026-11-15), és minden művelet után
          // bezárul.
          jsx.jsx("span", {
            style: { position: "relative", display: "inline-flex" },
            children: [
              jsx.jsx(CornerButton, {
                icon: "⚙",
                title: t("refreshPage") + " / " + t("restartHarness") + " / " + t("deployNow"),
                active: toolsOpen,
                disabled: busy,
                onClick: function () { setToolsOpen(!toolsOpen); }
              }),
              toolsOpen
                ? jsx.jsx("div", {
                  "data-dsh-ui-extras": "tools",
                  style: {
                    position: "absolute",
                    top: "100%",
                    right: "0",
                    marginTop: "4px",
                    zIndex: 900,
                    minWidth: "230px",
                    padding: "6px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                    borderRadius: "8px",
                    border: "1px solid rgba(127,127,127,.45)",
                    background: "var(--dsw-alias-bg-elevated, #1d1d21)",
                    boxShadow: "0 8px 24px rgba(0,0,0,.45)"
                  },
                  children: [
                    toolRow("⟳", t("refreshPage"), function () { setToolsOpen(false); refreshPage(); }, false),
                    toolRow("⭯", t("restartHarness"), function () { setToolsOpen(false); restartHarness(); }, busy),
                    toolRow("⇪", t("deployNow"), function () { setToolsOpen(false); deployPlugin(); }, busy)
                  ]
                })
                : null
            ]
          }),
          // ── hero gombsor befogadója ─────────────────────────────────────
          // MÉRT HIBA (2026-11-17, a felhasználó jelzése): „hiányzik a php, 1/2
          // és ftp gombok, a robot és költség gombok pedig más helyre vannak
          // bedobálva, nem a gombsorba”. A `conversation.input.dock` egy
          // FÜGGŐLEGES lista: minden bejegyzés külön sor, ezért a többi plugin
          // hero-példánya (robot, költség) és a korábban hiányzó fejléc-gombok
          // (PHP, 1/2, FTP) nem kerülhettek ebbe a sorba.
          //
          // Ezért a hero-változat hordoz egy befogadót: a többi plugin `hero`
          // fázisban ide PORTOLJA a saját gombját (a portál a valódi DOM-ba
          // rajzol, a slot bejegyzése `null`-t ad, így nem lesz plusz sor). A
          // sorrendet a portolt elemek CSS `order`-je adja, ugyanaz, mint a
          // fejléc-sorban (robot 0, költség 5, PHP 60, 1/2 61, FTP 62).
          heroVariant
            ? jsx.jsx("span", {
              "data-dsh-hero-actions": "1",
              style: { display: "inline-flex", alignItems: "center", gap: "6px", flex: "none" }
            })
            : null,
          status
            ? jsx.jsx("span", {
              "data-dsh-ui-extras": "status",
              title: status.text,
              style: {
                marginLeft: "6px",
                maxWidth: "220px",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: "11px",
                opacity: status.kind === "error" ? 0.95 : 0.75,
                color: status.kind === "error" ? "#ffb4ab" : "inherit"
              },
              children: status.text
            })
            : null,
          // Each panel sits in its own error boundary: a panel that throws must
          // not take the button row down with it.
          panelOpen
            ? jsx.jsx(PanelBoundary, {
              name: "Git panel",
              // A hibadoboz is a git panelhez tartozik: a "kívülre kattintás"
              // ne zárja be alatta, hogy a hibaüzenet olvasható/másolható
              // maradjon (lásd a kívülre kattintás effektjét).
              owner: "git",
              label: t("gitTitle"),
              onClose: function () { setPanelOpen(false); },
              children: jsx.jsx(GitPanel, {
                t: t,
                root: workspaceRoot(),
                // A commit-üzenet nyelvének alapértéke az aktív felületi nyelv,
                // de a tényleges választás a MUNKATERÜLETHEZ tartozik: a panel
                // saját HU/EN kapcsolója munkaterületenként jegyzi meg, ezért
                // lehet az egyik nyitott projekt angol, a másik magyar.
                localeId: localeId,
                onClose: function () { setPanelOpen(false); }
              })
            })
            : null,
          sshOpen
            ? jsx.jsx(PanelBoundary, {
              name: "SSH panel",
              label: t("sshTitle"),
              onClose: function () { setSshOpen(false); },
              children: jsx.jsx(SshPanel, { t: t, onClose: function () { setSshOpen(false); } })
            })
            : null,
          cmdOpen
            ? jsx.jsx(PanelBoundary, {
              name: "Terminal panel",
              label: t("cmdTitle"),
              onClose: function () { setCmdOpen(false); },
              children: jsx.jsx(CmdPanel, { t: t, workspace: workspaceRoot(), onClose: function () { setCmdOpen(false); } })
            })
            : null,
          permOpen
            ? jsx.jsx(PanelBoundary, {
              name: "Permissions panel",
              label: t("approvalPermissionsTitle"),
              onClose: function () { setPermOpen(false); },
              children: jsx.jsx(PermissionsPanel, { t: t, locale: props.locale, onClose: function () { setPermOpen(false); } })
            })
            : null
        ]
      });
    }

    /**
     * Nyelv, amiben a GÉP által írt commit üzenet születik.
     *
     * MIÉRT KÜLÖN a felület nyelvétől: a felület lehet magyar, miközben a repó
     * nyilvános, ezért angol commit üzenet kell. A választás ezért nem a globális
     * nyelvet állítja, hanem csak ezt a panelt.
     *
     * MIÉRT A MUNKATERÜLETHEZ TARTOZIK: a panel egyszerre több NYITOTT projekthez
     * dolgozik, és a döntés a REPÓról szól, nem a felületről — az egyik projekt
     * nyilvános (angol üzenet), a másik belső (magyar). Egyetlen közös érték ezért
     * hibás: a nyelv a munkaterület saját beállítása, a panel-tördeléssel együtt
     * (`state/panel-layout.json`, `/ui-extras/layout`). A böngésző tárolója erre
     * alkalmatlan: minden ablakgeneráció friss WebView2-profilt kap, így a
     * választás elveszne — ugyanaz a hiba, amiért a terminál-tördelés is a hostra
     * került.
     */
    function readGitCommitLang(workspace) {
      var stored = readTerminalPrefs(workspace).commitLang;
      return stored === "hu" || stored === "en" ? stored : "auto";
    }

    /** A commit-nyelv mentése a MUNKATERÜLET panel-tördelésébe. */
    function writeGitCommitLang(workspace, value) {
      savePanelLayout(workspace, { commitLang: value === "hu" || value === "en" ? value : "auto" });
    }

    /** A tényleges nyelv, amiben a host az automatikus üzenetet írja. */
    function resolveGitCommitLang(choice, localeId) {
      if (choice === "hu" || choice === "en") return choice;
      return isHungarianLocaleId(localeId) ? "hu" : "en";
    }

    /**
     * Git panel: the repositories of the current workspace with their branch,
     * tracking state and recent commit history. Data comes from the host route
     * `/ui-extras/git`, so git runs on the server next to the workspace.
     */
    // Memoized: the corner controls re-render on every statistics tick, and a
    // fresh element identity would remount the panel and drop the picked
    // repository. Memo keeps the component (and its local state) alive.
    /**
     * Az „FTP" fül megnyitója. A `dsh-ftp-deploy` plugin regisztrálja ezt a fület
     * (`sidebarRightTabs`), itt viszont nincs rá közvetlen hozzáférésünk, ezért
     * az `apply(ctx)` tölti fel (`ctx.sidebarRight.openTab("ftp")`).
     */
    var ftpOpenRef = { current: null };

    /**
     * Két repó-útvonal összevetése JUNCTION-TOLERÁNSAN: egyezik, vagy minden
     * szegmens egyezik az ELSŐ (meghajtó betű) kivételével.
     *
     * MIÉRT: a munkaterület gyökere és a host által jelentett repó-útvonal
     * eltérhet a meghajtó betűjében (junction, pl. `C:\Herd\…` ≙ `D:\Herd\…`).
     * Enélkül a FŐ repó „beágyazottnak” látszana, és félrevezető jelvényt kapna.
     */
    function sameRepoPath(a, b) {
      var left = String(a || "").replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
      var right = String(b || "").replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
      if (left === "" || right === "") return false;
      if (left === right) return true;
      var la = left.split("/");
      var lb = right.split("/");
      if (la.length !== lb.length || la.length < 2) return false;
      for (var i = 1; i < la.length; i += 1) {
        if (la[i] !== lb[i]) return false;
      }
      return true;
    }

    /**
     * Egy repó-sor SZEREPÉNEK feliratai — TISZTA függvény (csak a kapott
     * mezőkből számol, ezért a bundle-ból tesztelhető).
     *
     * MIÉRT: a host a `/ui-extras/git` válaszban megmondja a repó szerepét
     * (`role` = `main` | `gitlink` | `vendor` | `nested`).
     *
     * FELHASZNÁLÓI ELV (2026-11-29, második észrevétel): „többosoros tájékoztató
     * szövegek … indokolatlan, a használhatóságot rombolja — gyorstippbe kell
     * tenni”. Ezért a magyarázat CSAK a jelvény `title` (gyorstipp) szövegébe
     * kerül; a sor NEM kap látható bekezdést. A jelvény maga rövid marad.
     *
     * TARTALÉK (régi host, `role` nélkül): a beágyazottságot a `root`
     * összevetésével is felismerjük, hogy a félreérthető sor MÁR AKKOR is
     * feliratozva legyen, ha a host még a régi buildet futtatja.
     *
     * Visszatérés: `{ isMain, nested, badge, badgeHint }` (`badgeHint` = tooltip).
     */
    function repositoryRoleView(repository, index, t, root) {
      var repo = repository || {};
      var translate = typeof t === "function" ? t : function (key) { return key; };
      var role = typeof repo.role === "string" ? repo.role : "";
      var rootKnown = typeof root === "string" && root.replace(/[\\/]+$/u, "") !== "";
      var samePath = rootKnown && typeof repo.path === "string" && sameRepoPath(repo.path, root);
      var nested = repo.nested === true || (role !== "" && role !== "main") || (role === "" && rootKnown && !samePath);
      var isMain = !nested;

      if (nested) {
        // A gyorstipp: a magyarázat + a tények, egy sorba fűzve (a felület nem
        // foglal vele helyet).
        var facts = [translate("gitNestedExplain")];
        if (repo.originLabel) facts.push(translate("gitNestedOrigin", { origin: repo.originLabel }));
        if (repo.shallow) facts.push(translate("gitNestedShallow"));
        if (repo.gitlink) facts.push(translate("gitNestedGitlinkNote"));
        else if (repo.ignoredByParent) facts.push(translate("gitNestedIgnoredNote"));
        else if (role !== "") facts.push(translate("gitNestedOwn"));

        return {
          isMain: false,
          nested: true,
          badge: translate("gitNestedBadge"),
          badgeHint: facts.join(" · ")
        };
      }

      if (role === "" && !rootKnown) return { isMain: index === 0, nested: false, badge: "", badgeHint: "" };

      return {
        isMain,
        nested: false,
        badge: translate("gitMainRepoBadge"),
        badgeHint: translate("gitMainRepoHint")
      };
    }

    /**
     * Az FTP blokk fejlécének deploy-összefoglalója — TISZTA függvény.
     *
     * `text`: a felületre kerülő RÖVID szöveg („utolsó feltöltés: 7327802” vagy
     * „még nem volt feltöltés”), `hint`: a gyorstipp, ami megmagyarázza, hogy ez
     * a blokk a tárhelyre feltöltés állapota, nem a repók commit-listája.
     * (2026-11-29: a hosszú magyarázat nem foglalhat helyet a panelben.)
     */
    function ftpDeploySummary(profile, t) {
      var translate = typeof t === "function" ? t : function (key) { return key; };
      var sha = profile && typeof profile.lastDeploySha === "string" ? profile.lastDeploySha.trim() : "";

      return {
        text: sha !== ""
          ? translate("gitFtpLastDeploy", { sha: sha.slice(0, 7) })
          : translate("gitFtpNoDeploy"),
        hint: translate("gitFtpBlockHint")
      };
    }

    var GitPanel = react.memo(function GitPanel(props) {
      var t = props.t;
      var state = react.useState({ status: "loading" });
      var data = state[0];
      var setData = state[1];

      var ghState = react.useState({ status: "loading" });
      var github = ghState[0];
      var setGithub = ghState[1];

      var actionState = react.useState(null);
      var action = actionState[0];
      var setAction = actionState[1];

      // A kiadás futása a HOST-on él, nem ebben a panelben: ha a panel újra
      // renderelődik (fülváltás, ablak-újranyitás), a helyi `busy` elfelejtené,
      // és a gomb újra nyomható lenne egy futó kiadás mellé. Ezért ezt az
      // állapotot a `release-status` végpontból tükrözzük (a gomb ez alapján
      // inaktív, amíg a kiadás nem hozható létre).
      var releaseState = react.useState(false);
      var releaseFlying = releaseState[0];
      var setReleaseFlying = releaseState[1];

      // FTP gyorsgomb: a munkaterülethez tartozó profilt keressük a host
      // `/ftp/profiles` listájából (a profil `localRoot`-ja dönti el).
      var ftpState = react.useState({ status: "loading", profiles: [] });
      var ftpData = ftpState[0];
      var setFtpData = ftpState[1];
      var ftpConfirmState = react.useState(false);
      var ftpConfirmLarge = ftpConfirmState[0];
      var setFtpConfirmLarge = ftpConfirmState[1];
      // A kiválasztott profil ELŐNÉZETE a Git panelben (felpuffantós blokk:
      // feltöltendő/törlendő fájlok száma és listája) — hogy ne vakon töltsön.
      var ftpPreviewState = react.useState(null);
      var ftpPreview = ftpPreviewState[0];
      var setFtpPreview = ftpPreviewState[1];

      // The picked repository is remembered on the HOST, so reopening the panel
      // — or restarting the window, which mints a fresh browser profile — does
      // not silently drop the selection the user already made.
      var pickState = react.useState(function () {
        return typeof readTerminalPrefs(props.root).repo === "string" ? readTerminalPrefs(props.root).repo : "";
      });
      var pickedRepo = pickState[0];
      var setPickedRepo = pickState[1];

      /**
       * Whether the reader has picked a commit language BY HAND in this
       * workspace. The host answers the layout fetch asynchronously, and a slow
       * answer must not undo a click that happened while it was in flight.
       */
      var langTouched = react.useRef(false);

      // Munkaterület-váltás: az új projekt a SAJÁT mentett nyelvét kapja, és a
      // kézi érintés jelzője nullázódik — különben az új projekt örökölné a régit.
      // (Az állapot lentebb deklarálódik, de az effekt a render UTÁN fut, ezért a
      // `var`-ral hoistolt beállító itt is elérhető.)
      react.useEffect(function () {
        langTouched.current = false;
        setCommitLangChoice(readGitCommitLang(props.root));
      }, [props.root]);

      // One fetch of this workspace's layout, then the selection is applied.
      react.useEffect(function () {
        if (!props.root) return undefined;
        var alive = true;
        loadPanelLayout(props.root).then(function (layout) {
          if (!alive || !layout) return;
          if (typeof layout.repo === "string" && layout.repo !== "") setPickedRepo(layout.repo);
          // A host a munkaterület MENTETT commit-nyelvét is a válaszban adja; a
          // közben kézzel átállított értéket egy lassú válasz nem írhatja felül.
          if (!langTouched.current) setCommitLangChoice(readGitCommitLang(props.root));
        });
        return function () { alive = false; };
      }, [props.root]);

      react.useEffect(function () {
        if (!props.root || pickedRepo === "") return undefined;
        var timer = setTimeout(function () {
          savePanelLayout(props.root, { repo: pickedRepo });
        }, 400);
        return function () { clearTimeout(timer); };
      }, [props.root, pickedRepo]);

      var nameState = react.useState("");
      var newName = nameState[0];
      var setNewName = nameState[1];

      var privateState = react.useState(true);
      var privateRepo = privateState[0];
      var setPrivateRepo = privateState[1];

      // Optional commit message; empty means the host generates one from the
      // first changed path and the date.
      var messageState = react.useState("");
      var commitMessage = messageState[0];
      var setCommitMessage = messageState[1];

      // Commit üzenet nyelve (HU/EN/Automatikus): a felület nyelvétől független
      // választás, mert egy nyilvános repóhoz angol üzenet kell akkor is, ha a
      // felület magyar. A választás a MUNKATERÜLETHEZ tartozik (a nyitott
      // projektenként más lehet), és a host tárolja a panel-tördeléssel együtt.
      // Alapérték (amíg ehhez a munkaterülethez nincs mentett érték): az aktív
      // felületi nyelv.
      var commitLangState = react.useState(function () { return readGitCommitLang(props.root); });
      var commitLangChoice = commitLangState[0];
      var setCommitLangChoice = commitLangState[1];
      // Csak a KIVÁLASZTOTT nyelv látszik (a gomb felirata HU vagy EN); minden
      // további nyelv egy kattintásra van. Amíg nincs kézi választás, a felület
      // nyelvét követi — ezt a tooltip mondja meg.
      var commitLang = resolveGitCommitLang(commitLangChoice, props.localeId);
      var commitLangLabel = commitLang.toUpperCase();

      function toggleCommitLang() {
        var next = commitLang === "hu" ? "en" : "hu";
        // A jelző a mentés ELŐTT áll be: a host válasza ne írja felül a kattintást.
        langTouched.current = true;
        writeGitCommitLang(props.root, next);
        setCommitLangChoice(next);
      }

      // Local repositories below the workspace root.
      function loadGit() {
        var root = props.root;
        if (!root) {
          setData({ status: "error", error: t("gitNoWorkspace") });
          return;
        }
        setData(function (previous) {
          // Keep the previous rows on a refresh: a commit or push must not blank
          // the panel while the request is in flight.
          return previous && previous.status === "ready" ? previous : { status: "loading" };
        });
        fetch("/ui-extras/git?root=" + encodeURIComponent(root), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            setData(body && body.ok === true ? { status: "ready", body: body } : { status: "error", error: (body && body.error) || "?" });
          })
          .catch(function (error) {
            setData({ status: "error", error: String(error && error.message ? error.message : error) });
          });
      }

      react.useEffect(function () { loadGit(); }, [props.root]);

      // GitHub CLI state and the repository list of the signed-in account.
      function loadGithub() {
        setGithub({ status: "loading" });
        fetch("/ui-extras/github" + (props.root ? "?root=" + encodeURIComponent(props.root) : ""), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) { setGithub(body && body.ok === true ? { status: "ready", body: body } : { status: "error", error: (body && body.error) || "?" }); })
          .catch(function (error) { setGithub({ status: "error", error: String(error && error.message ? error.message : error) }); });
      }

      react.useEffect(function () { loadGithub(); }, [props.root]);

      /**
       * Run one GitHub action on the host and report its result.
       *
       * A commit or a push CHANGES the repository state, so the git snapshot has
       * to be reloaded too — reloading only the GitHub side left the Push button
       * enabled and the ahead counter stale, which made a successful push look
       * like it had not happened. `after` runs on success, which is where a
       * consumed commit message is cleared.
       */
      function runGithubAction(params, after) {
        var label = params.action === "push" ? t("gitPushing")
          : params.action === "commit" ? t("gitCommitting")
            : params.action === "create" ? t("ghCreating")
              : t("ghWorking");
        setAction({ status: "working", message: label });
        var query = Object.keys(params)
          .map(function (key) { return encodeURIComponent(key) + "=" + encodeURIComponent(params[key]); })
          .join("&");
        fetch("/ui-extras/github-action?" + query, { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setAction({ status: "done", message: body.output || body.remote || t("ghDone") });
              loadGithub();
              // Only a commit or a push moves the branch, but reloading the
              // snapshot unconditionally is cheaper than reasoning about which
              // action touches which field.
              loadGit();
              // FELHASZNÁLÓI KÉRÉS (2026-11-16): „az előnézetet triggerelje a
              // commit”. A commit után a feltöltendő/törlendő lista megváltozhat
              // (a fájlok „committed” eredetűvé válnak), ezért az FTP blokk
              // előnézete is frissül — nem kell kézzel a ⟳ gombra kattintani.
              if (params.action === "commit" || params.action === "push") refreshFtpPreview();
              if (typeof after === "function") after(body);
            } else {
              setAction({ status: "error", message: (body && body.error) || "?" });
            }
          })
          .catch(function (error) {
            setAction({ status: "error", message: String(error && error.message ? error.message : error) });
          });
      }

      /**
       * Panelnyitáskor megkérdezi a hostot: fut-e már kiadás? Ha igen, a gomb
       * inaktív lesz és a szokásos pollozás veszi át — így nem lehet egy futó
       * kiadás mellé másodikat indítani (a korábbi viselkedés ezt engedte).
       */
      function probeRelease() {
        fetch("/ui-extras/github-action?action=release-status", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) { setReleaseFlying(false); return; }
            var flying = (body.state === "running" || body.state === "starting") && body.inFlight === true;
            setReleaseFlying(flying);
            if (flying) {
              setAction({
                status: "working",
                message: t("gitReleaseRunning") + (body.tag ? " (" + String(body.tag) + ")" : (body.version ? " (v" + String(body.version) + ")" : ""))
              });
              pollRelease(0);
            }
          })
          .catch(function () { setReleaseFlying(false); });
      }

      react.useEffect(function () { probeRelease(); }, []);

      // ─── FTP gyorsgomb ─────────────────────────────────────────────────
      function openFtpTab() {
        if (ftpOpenRef.current) ftpOpenRef.current();
      }

      function normalizeFsPath(value) {
        return String(value || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      }

      function loadFtpProfiles() {
        fetch("/ftp/profiles", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            setFtpData({
              status: body && body.ok === true ? "ready" : "error",
              profiles: (body && body.profiles) || []
            });
          })
          .catch(function () { setFtpData({ status: "error", profiles: [] }); });
      }

      react.useEffect(function () { loadFtpProfiles(); }, [props.root]);

      // Ha van profil ehhez a munkaterülethez, a blokk előnézete is betölt.
      react.useEffect(function () {
        var profile = ftpProfileFor(props.root);
        if (profile) loadFtpPreview(profile.id);
        else setFtpPreview(null);
      }, [ftpData, props.root]);

      /** A munkaterülethez tartozó FTP-profil (a `localRoot` egyezése alapján). */
      function ftpProfileFor(root) {
        var target = normalizeFsPath(root);
        if (!target) return null;
        var list = ftpData.profiles || [];
        for (var i = 0; i < list.length; i += 1) {
          // A junction miatt a `localRoot` (pl. C:\Herd\…) és a panel
          // munkaterülete (D:\Herd\…) eltérhet. Sorrend: a host által feloldott
          // `localRootReal` (ha a futó host már adja) → pontos egyezés → a
          // junction-alak (minden szegmens egyezik a meghajtó betűjén kívül).
          if (sameFsPath(list[i].localRootReal, target)) return list[i];
          if (sameFsPath(list[i].localRoot, target)) return list[i];
        }
        return null;
      }

      /**
       * Két útvonal összevetése junction-toleránsan: egyezik, vagy minden
       * szegmens egyezik az ELSŐ (meghajtó) kivételével — pl.
       * `C:\Herd\projekt` ≙ `D:\Herd\projekt`. Ez a gyakorlatban a junction
       * esete; két különböző, azonos nevű projekt elvi ütközése vállalt kockázat
       * (a host `localRootReal` mezője pontos, ha a host már friss).
       */
      function sameFsPath(a, b) {
        var left = normalizeFsPath(a);
        var right = normalizeFsPath(b);
        if (!left || !right) return false;
        if (left === right) return true;
        var la = left.split("/");
        var lb = right.split("/");
        if (la.length !== lb.length || la.length < 2) return false;
        for (var i = 1; i < la.length; i += 1) {
          if (la[i] !== lb[i]) return false;
        }
        return true;
      }

      /**
       * Az aktuális munkaterülethez tartozó profil előnézetének frissítése.
       * Hívja a commit/push sikerág (felhasználói kérés: „az előnézetet
       * triggerelje a commit”), a deploy vége és a „⟳ Előnézet” gomb.
       */
      function refreshFtpPreview() {
        var profile = ftpProfileFor(props.root);
        if (profile) loadFtpPreview(profile.id);
      }

      /** A profil előnézete a Git panel blokkjához. */
      function loadFtpPreview(profileId) {        if (!profileId) return;
        setFtpPreview(null);
        fetch("/ftp/preview?id=" + encodeURIComponent(profileId), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) { setFtpPreview(body && typeof body === "object" ? body : { ok: false, error: "?" }); })
          .catch(function (error) { setFtpPreview({ ok: false, error: String(error && error.message ? error.message : error) }); });
      }

      /** „A mostani git állapot már fent van" — a baseline beállítása a panelből. */
      function runFtpBaseline(profileId) {
        if (!profileId) return;
        fetch("/ftp/baseline?id=" + encodeURIComponent(profileId), { method: "POST", headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              loadFtpProfiles();
              loadFtpPreview(profileId);
              loadGit();
              setAction({ status: "done", message: t("gitFtpBaselineDone", { sha: String(body.lastDeploySha || "").slice(0, 7) }) });
            } else {
              setAction({ status: "error", message: (body && body.error) || "?" });
            }
          })
          .catch(function (error) { setAction({ status: "error", message: String(error && error.message ? error.message : error) }); });
      }

      function ftpSize(value) {
        var n = Number(value) || 0;
        if (n < 1024) return n + " B";
        if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
        return (n / 1048576).toFixed(2) + " MB";
      }

      /** A futó FTP-művelet követése (2 s), a végén frissítjük a git-snapshotot. */
      function pollFtp(tick) {
        if (tick > 600) {
          setAction({ status: "error", message: t("gitFtpTimeout") });
          loadFtpProfiles();
          loadGit();
          return;
        }
        setTimeout(function () {
          fetch("/ftp/status", { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (body) {
              if (!body || body.ok !== true) { pollFtp(tick + 1); return; }
              if (body.state === "running") {
                setAction({
                  status: "working",
                  message: t("gitFtpRunning") + (body.total ? " (" + (body.done || 0) + "/" + body.total + ")" : "")
                });
                pollFtp(tick + 1);
                return;
              }
              if (body.state === "done" && body.result) {
                var r = body.result;
                setAction({
                  status: "done",
                  message: t("gitFtpDone", {
                    uploaded: r.uploaded ?? 0,
                    deleted: r.deleted ?? 0,
                    size: ftpSize(r.bytes)
                  })
                });
                // A feltöltés után az előnézet már üres: frissítjük a blokkot.
                var afterDeploy = ftpProfileFor(props.root);
                if (afterDeploy) loadFtpPreview(afterDeploy.id);
              } else if (body.state === "failed") {
                setAction({ status: "error", message: t("gitFtpFailed", { error: body.error || "?" }) });
              } else {
                setAction({ status: "done", message: t("gitFtpIdle") });
              }
              loadFtpProfiles();
              loadGit();
            })
            .catch(function () { pollFtp(tick + 1); });
        }, 2000);
      }

      /**
       * FTP deploy a munkaterülethez tartozó profillal: előnézet -> (nagy esetén
       * második kattintás) -> push. Profil nélkül az FTP fület nyitja meg.
       */
      function runFtpDeploy() {
        var profile = ftpProfileFor(props.root);
        if (!profile) { openFtpTab(); return; }
        setAction({ status: "working", message: t("gitFtpChecking") });
        fetch("/ftp/preview?id=" + encodeURIComponent(profile.id), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) {
              setAction({ status: "error", message: (body && body.error) || "?" });
              return;
            }
            if (body.needsBaseline) {
              setAction({ status: "error", message: t("gitFtpNeedBaseline") });
              openFtpTab();
              return;
            }
            var files = body.files || [];
            if (files.length === 0) {
              setFtpConfirmLarge(false);
              setAction({ status: "done", message: t("gitFtpNothing") });
              return;
            }
            var large = body.large === true;
            if (large && !ftpConfirmLarge) {
              var total = files.reduce(function (sum, file) { return sum + (Number(file.size) || 0); }, 0);
              setFtpConfirmLarge(true);
              setAction({
                status: "error",
                message: t("gitFtpConfirmLarge", { n: files.length, size: ftpSize(total) })
              });
              return;
            }
            setFtpConfirmLarge(false);
            fetch("/ftp/push?id=" + encodeURIComponent(profile.id) + "&confirm=1" + (large ? "&forceLarge=1" : ""), {
              method: "POST",
              headers: { Accept: "application/json" }
            })
              .then(function (response) { return response.json(); })
              .then(function (started) {
                if (!started || started.ok !== true) {
                  setAction({ status: "error", message: (started && started.error) || "?" });
                  return;
                }
                setAction({ status: "working", message: t("gitFtpRunning") });
                pollFtp(0);
              })
              .catch(function (error) {
                setAction({ status: "error", message: String(error && error.message ? error.message : error) });
              });
          })
          .catch(function (error) {
            setAction({ status: "error", message: String(error && error.message ? error.message : error) });
          });
      }

      /**
       * Kiadás: a host LEVÁLASZTOTT folyamatot indít, ezért a kimenet nem jön
       * vissza a böngészőbe. Az állapotot a `release-status` végpontról pollozzuk
       * (2 s), legfeljebb 10 percig — a végén a panel KIÍRJA az eredményt (kész +
       * link, vagy a hibaüzenet). A ciklus kötött, hogy ne maradjon futva (§1.7).
       */
      function runRelease() {
        if (releaseFlying) return;
        setAction({ status: "working", message: t("gitReleasing") });
        fetch("/ui-extras/github-action?action=release", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) {
              setReleaseFlying(false);
              setAction({ status: "error", message: (body && body.error) || "?" });
              return;
            }
            setReleaseFlying(true);
            loadGithub();
            loadGit();
            pollRelease(0);
          })
          .catch(function (error) {
            setReleaseFlying(false);
            setAction({ status: "error", message: String(error && error.message ? error.message : error) });
          });
      }

      function pollRelease(tick) {
        if (tick > 300) {
          setReleaseFlying(false);
          setAction({ status: "error", message: t("gitReleaseTimeout") });
          // A git-snapshot frissítése MINDEN lezáró ágban kell: a Kiadás gomb
          // inaktívvá válása a `releaseTag`-en múlik, nem a státuszfájlon.
          loadGit();
          return;
        }
        setTimeout(function () {
          fetch("/ui-extras/github-action?action=release-status", { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (body) {
              if (!body || body.ok !== true) { pollRelease(tick + 1); return; }
              var tag = String(body.tag || "");
              // A kiadás véget ért, ha a host szerint már nem fut (a pid halála
              // önmagában nem elég: a szkript saját pid-je a hostból nézve
              // ellenőrizhetetlen lehet) — ilyenkor nem várunk tovább.
              if ((body.state === "running" || body.state === "starting") && body.inFlight !== true) {
                setReleaseFlying(false);
                setAction({ status: "error", message: t("gitReleaseStale") });
                loadGit();
                return;
              }
              if (body.state === "done") {
                setReleaseFlying(false);
                setAction({ status: "done", message: t("gitReleaseDone", { tag: tag || "?", url: String(body.url || "") }) });
                loadGithub();
                loadGit();
                return;
              }
              if (body.state === "failed") {
                setReleaseFlying(false);
                // A napló utolsó sorai adják a valódi okot (git/gh stderr).
                var tail = String(body.logTail || "")
                  .split("\n")
                  .filter(function (line) { return line.trim() !== ""; })
                  .slice(-2)
                  .join(" · ");
                setAction({
                  status: "error",
                  message: t("gitReleaseFailed", { error: String(body.error || "?") })
                    + (tail !== "" ? " · " + tail.slice(-260) : "")
                });
                loadGit();
                return;
              }
              if (body.state === "none") {
                setReleaseFlying(false);
                setAction({ status: "done", message: t("gitReleaseIdle") });
                // Ha a státuszfájl olvashatatlan/eltűnt, a git-snapshot akkor is
                // megmondja, hogy a legfrissebb commit már kiadott-e.
                loadGit();
                return;
              }
              setReleaseFlying(true);
              setAction({
                status: "working",
                message: t("gitReleaseRunning") + (tag !== "" ? " (" + tag + ")" : (body.version ? " (v" + String(body.version) + ")" : ""))
              });
              pollRelease(tick + 1);
            })
            .catch(function () { pollRelease(tick + 1); });
        }, 2000);
      }

      var repositories = data.status === "ready" ? data.body.repositories : [];
      var githubBody = github.status === "ready" ? github.body : null;
      var githubRepos = githubBody && githubBody.repositories ? githubBody.repositories : [];
      // A munkaterülethez tartozó FTP-profil — a render TÖBB helyén kell (a
      // gyorsgomb az akciósorban és az FTP blokk a repók alatt), ezért a render
      // szintjén egyszer számoljuk. MÉRT HIBA (2026-11-16): a blokk az
      // akciósor IIFE-jében deklarált változóra hivatkozott → „ftpProfile is not
      // defined", a Git panel elszállt (a hibahatár ki is írta).
      var ftpProfile = ftpProfileFor(props.root);

      return jsx.jsxs("div", {
        "data-dsh-ui-extras": "git-panel",
        style: {
          position: "fixed",
          top: "56px",
          right: "12px",
          zIndex: 700,
          maxHeight: "calc(100vh - 220px)",
          width: "min(680px, 90vw)",
          maxHeight: "60vh",
          overflowY: "auto",
          padding: "10px 12px",
          border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))",
          borderRadius: "10px",
          background: "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.98))",
          color: "var(--dsw-alias-label-primary, #e8eaed)",
          boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
          fontSize: "12px",
          lineHeight: "18px",
          textAlign: "left"
        },
        children: [
          jsx.jsxs("div", {
            style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" },
            children: [
              jsx.jsx("strong", { children: t("gitTitle") }),
              // A ✕ mellett, attól BALRA: a commit üzenet nyelvének választója.
              // Egyszerre mindig csak a kiválasztott nyelv látszik; a másik
              // nyelv egy kattintásra van (a gomb a kettő között vált).
              jsx.jsx("button", {
                type: "button",
                title: t("gitCommitLangToggle", { lang: commitLang.toUpperCase() }),
                "aria-label": t("gitCommitLangToggle", { lang: commitLang.toUpperCase() }),
                onClick: toggleCommitLang,
                style: {
                  marginLeft: "auto",
                  marginRight: "8px",
                  border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.35))",
                  borderRadius: "6px",
                  background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.10))",
                  color: "inherit",
                  cursor: "pointer",
                  font: "inherit",
                  fontWeight: 600,
                  padding: "1px 8px"
                },
                children: commitLangLabel
              }),
              jsx.jsx("button", {
                type: "button",
                onClick: props.onClose,
                style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                children: "✕"
              })
            ]
          }),
          // Commit / push row: both buttons are disabled when there is nothing
          // to do, and the message is optional (the host generates one).
          repositories.length > 0
            ? (function () {
              var primary = repositories[0];
              var state = data.status === "ready" && data.body ? data.body : null;
              var busy = action !== null && action.status === "working";
              var canCommit = primary.ok === true && (primary.changed > 0 || primary.untracked > 0) && !busy;
              var canPush = primary.ok === true && primary.ahead > 0 && !busy;
              // KIADÁS NÉMÍTÁSA (felhasználói kérés, 2026-11-16): ha a legfrissebb
              // commiton már van kiadási tag, ehhez a commithoz már készült kiadás —
              // új kiadás csak ÚJ committal készíthető, ezért a gomb inaktív.
              var releasedTag = primary.ok === true && typeof primary.releaseTag === "string" ? primary.releaseTag : "";
              // Tartalék ág a régi hosthoz: a kiadás-kirakó szkript a kiadást
              // mindig egy `Release vX.Y.Z` commitba zárja, és a kiadás után az a
              // legfrissebb commit (a tag és a GitHub Release ugyanabban a
              // futásban készül). Ha tehát a legfrissebb commit ez, akkor ehhez a
              // commithoz már van kiadás — a gomb inaktív.
              if (releasedTag === "" && primary.ok === true && Array.isArray(primary.commits) && primary.commits.length > 0) {
                var releaseSubject = /^Release (v\d+\.\d+\.\d+)$/.exec(String(primary.commits[0].subject || "").trim());
                if (releaseSubject) releasedTag = releaseSubject[1];
              }
              var releaseDisabled = busy || releaseFlying || releasedTag !== "";
              // Az `ftpProfile` a render szintjén számolódik (a blokk is használja).
              var releaseTitle = releaseFlying
                ? t("gitReleaseBusy")
                : releasedTag !== ""
                  ? t("gitReleaseAlready", { tag: releasedTag })
                  : t("gitReleaseHint") + (primary.sinceRelease > 0 && primary.lastReleaseTag
                    ? " · " + t("gitReleasePending", { n: primary.sinceRelease, last: primary.lastReleaseTag })
                    : "");
              return jsx.jsxs("div", {
                style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" },
                children: [
                  jsx.jsx("input", {
                    type: "text",
                    value: commitMessage,
                    placeholder: t("gitCommitPlaceholder"),
                    onChange: function (event) { setCommitMessage(event.currentTarget.value); },
                    style: { flex: "1 1 220px", padding: "2px 6px", borderRadius: "6px", background: "transparent", color: "inherit", border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", font: "inherit" }
                  }),
                  jsx.jsx("button", {
                    type: "button",
                    disabled: !canCommit,
                    title: canCommit ? t("gitCommit") : t("gitCommitDisabled"),
                    onClick: function () {
                      // The message is cleared only once the commit actually
                      // succeeded, so a failed commit does not lose what was typed.
                      runGithubAction({ action: "commit", root: props.root, message: commitMessage, lang: commitLang }, function () { setCommitMessage(""); });
                    },
                    style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: canCommit ? "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))" : "transparent", color: "inherit", opacity: canCommit ? 1 : 0.45, cursor: canCommit ? "pointer" : "not-allowed", font: "inherit", padding: "2px 10px" },
                    children: t("gitCommit")
                  }),
                  jsx.jsx("button", {
                    type: "button",
                    disabled: !canPush,
                    title: canPush ? t("gitPush") : t("gitPushDisabled"),
                    onClick: function () { runGithubAction({ action: "push", root: props.root }); },
                    style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: canPush ? "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))" : "transparent", color: "inherit", opacity: canPush ? 1 : 0.45, cursor: canPush ? "pointer" : "not-allowed", font: "inherit", padding: "2px 10px" },
                    children: t("gitPush")
                  }),
                  // FTP deploy gyorsgomb a Kiadás ELŐTT: a tipikus sorrend a
                  // tárhelyre feltöltés, aztán (ha kell) új telepítő-kiadás.
                  // Profil nélkül nem indít, hanem az FTP fület nyitja meg.
                  jsx.jsx("button", {
                    type: "button",
                    title: ftpProfile ? t("gitFtpHint") : t("gitFtpSetupHint"),
                    disabled: busy,
                    onClick: function () { runFtpDeploy(); },
                    style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: busy ? "transparent" : "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", opacity: busy ? 0.45 : 1, cursor: busy ? "not-allowed" : "pointer", font: "inherit", padding: "2px 10px" },
                    children: ftpProfile ? t("gitFtp") : t("gitFtpSetup")
                  }),
                  // Kiadás: a commit + tag + push + GitHub Release egy lépésben.
                  // Ez a projekt TELEPÍTHETŐ verzió (a bin\ exe-k a repóban vannak),
                  // ezért a push önmagában nem elég: a verzió és a Release is kell.
                  jsx.jsx("button", {
                    type: "button",
                    title: releaseTitle,
                    disabled: releaseDisabled,
                    onClick: function () { runRelease(); },
                    style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: releaseDisabled ? "transparent" : "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", opacity: releaseDisabled ? 0.45 : 1, cursor: releaseDisabled ? "not-allowed" : "pointer", font: "inherit", padding: "2px 10px" },
                    children: releaseFlying ? t("gitReleaseBusyShort") : releasedTag !== "" ? t("gitReleaseTagged") : t("gitRelease")
                  }),
                  primary.ok === true
                    ? jsx.jsx("span", {
                      // Az „állapot” eddig csak ennyi volt: „↑0 ↓0”. Ez két
                      // COMMIT-szám (feltolásra váró, illetve a távoli ágon
                      // lévő commitok), nem fájlszám — ezért most ki van írva,
                      // mennyi megy commitra és mennyi pushra.
                      style: { opacity: 0.7 },
                      title: t("gitStatusTooltip"),
                      children: "↑" + primary.ahead + " ↓" + primary.behind
                        + " · " + t("gitCommitFiles") + " " + (primary.changed + primary.untracked)
                    })
                    : null,
                  // Operation feedback: the two buttons look identical before and
                  // after a push, so without this the only evidence is the output
                  // line at the bottom of a long panel.
                  // A VÉGEREDMÉNYT (kész/hiba) viszont CSAK az alsó sor írja ki
                  // egyszer — korábban mindkét hely kiírta, ezért jelent meg a
                  // hibaüzenet duplán (MÉRT HIBA 2026-11-16).
                  action && action.status === "working"
                    ? jsx.jsx("span", {
                      style: { opacity: 0.75 },
                      title: action.message || "",
                      children: "⏳ " + (action.message || "")
                    })
                    : null
                ]
              });
            })()
            : null,
          // A HOST-verzió jelzése (2026-11-29): a commit-névadás a HOSTON fut, a
          // futó Harness viszont a bootkori kódot futtatja, ezért egy új
          // beszélgetés nem hozza be a javítást. Ha a git-válaszban nincs `role`
          // mező (a 2026-11-29-i host új mezője), a host régi.
          // FELHASZNÁLÓI ELV: EGY rövid sor, a magyarázat gyorstippben — a panel
          // nem foglal helyet többosoros tájékoztatással.
          data.status === "ready" && repositories.length > 0 && typeof repositories[0].role !== "string"
            ? jsx.jsx("div", {
              title: t("gitHostOldHint"),
              style: { marginTop: "-2px", marginBottom: "4px", opacity: 0.8, fontSize: "11px", lineHeight: "15px", color: "#fcd34d" },
              children: t("gitHostOldHintShort")
            })
            : null,
          data.status === "loading" ? jsx.jsx("div", { children: t("balanceLoading") }) : null,
          data.status === "error" ? jsx.jsx("div", { children: t("gitError") + data.error }) : null,
          data.status === "ready" && repositories.length === 0
            ? jsx.jsx("div", { children: t("gitNoRepositories") })
            : null,
          repositories.map(function (repository, index) {
            // A host a repó SZEREPÉT is küldi (`role`): a munkaterület saját
            // repója `main`, minden más beágyazott (`gitlink` / `vendor` /
            // `nested`). Régi hostnál a mező hiányzik → nincs jelölés (a régi
            // kinézet marad), ezért a kliens visszafelé kompatibilis.
            // A feliratok a tiszta `repositoryRoleView`-ból jönnek (tesztelve).
            var view = repositoryRoleView(repository, index, t, props.root);
            return jsx.jsxs("div", {
              style: { marginTop: index === 0 ? 0 : "10px", paddingTop: index === 0 ? 0 : "8px", borderTop: index === 0 ? 0 : "1px solid rgba(255,255,255,0.10)" },
              children: [
                jsx.jsx("div", {
                  style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" },
                  children: [
                    jsx.jsx("code", { style: { color: "var(--dsw-alias-label-primary, #f9fafb)" }, children: repository.path }),
                    repository.ok
                      ? jsx.jsx("span", { style: { opacity: 0.7 }, children: "(" + (repository.branch || "?") + ")" })
                      : null,
                    repository.ok ? jsx.jsx("span", {
                      style: { opacity: 0.8 },
                      title: t("gitChangedHint"),
                      children: t("gitChanged") + repository.changed + " · " + t("gitUntracked") + repository.untracked
                    }) : null,
                    repository.ok && (repository.ahead > 0 || repository.behind > 0)
                      ? jsx.jsx("span", { style: { opacity: 0.8 }, title: t("gitAheadBehindHint"), children: "↑" + repository.ahead + " ↓" + repository.behind })
                      : null,
                    // Szerep-jelvény: a beágyazott repót nem szabad a
                    // munkaterület saját repójaként olvasni (2026-11-29).
                    view.badge !== ""
                      ? jsx.jsx("span", {
                        title: view.badgeHint,
                        style: {
                          padding: "0 6px",
                          borderRadius: "999px",
                          border: view.nested ? "1px solid rgba(255,255,255,0.28)" : "1px solid rgba(255,255,255,0.16)",
                          opacity: view.nested ? 0.9 : 0.7,
                          fontSize: "11px",
                          whiteSpace: "nowrap"
                        },
                        children: view.badge
                      })
                      : null
                  ]
                }),
                repository.ok === false ? jsx.jsx("div", { style: { opacity: 0.8 }, children: repository.error }) : null,
                repository.ok
                  ? jsx.jsx("ul", {
                    style: { margin: "4px 0 0", padding: 0, listStyle: "none" },
                    children: (repository.commits || []).slice(0, 10).map(function (commit) {
                      return jsx.jsxs("li", {
                        style: { display: "flex", gap: "8px", whiteSpace: "nowrap", overflow: "hidden" },
                        children: [
                          jsx.jsx("code", { style: { opacity: 0.7, flex: "0 0 auto" }, children: commit.hash }),
                          jsx.jsx("span", {
                            style: { flex: "0 0 auto", opacity: 0.6 },
                            title: commit.author ? commit.author : "",
                            children: formatCommitStamp(commit.date)
                          }),
                          jsx.jsx("span", { style: { overflow: "hidden", textOverflow: "ellipsis" }, children: commit.subject })
                        ]
                      }, commit.hash);
                    })
                  })
                  : null
              ]
            }, repository.path);
          }),
          // ------------------------------------------------------- FTP blokk
          // A KIVÁLASZTOTT FTP-profil a repó alatt, előnézettel — ugyanaz, amit
          // a Felpuffantóban megszoktál: mennyi fájl megy fel, mennyi törlődik,
          // és pontosan melyek. Így nem vakon kell feltölteni.
          ftpProfile
            ? (function () {
              var pending = ftpPreview && ftpPreview.ok === true && Array.isArray(ftpPreview.files) ? ftpPreview.files : null;
              var blockedCount = ftpPreview && ftpPreview.ok === true && Array.isArray(ftpPreview.blocked) ? ftpPreview.blocked.length : 0;
              var uploads = pending ? pending.filter(function (file) { return file.action !== "delete"; }) : [];
              var deletes = pending ? pending.filter(function (file) { return file.action === "delete"; }) : [];
              var totalBytes = pending ? pending.reduce(function (sum, file) { return sum + (Number(file.size) || 0); }, 0) : 0;
              // A fejléc deploy-összefoglalója tiszta függvényből jön (tesztelt):
              // a hosszú magyarázat CSAK gyorstipp (`hint`), a felületre rövid
              // szöveg (`text`) kerül (2026-11-29, felhasználói elv).
              var deploy = ftpDeploySummary(ftpProfile, t);
              return jsx.jsxs("div", {
                style: { marginTop: "12px", paddingTop: "8px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))" },
                children: [
                  jsx.jsxs("div", {
                    style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
                    children: [
                      jsx.jsx("strong", { children: t("gitFtpBlockTitle") }),
                      jsx.jsx("span", { style: { opacity: 0.85, fontSize: "12px" }, children: ftpProfile.name || ftpProfile.id }),
                      jsx.jsx("code", { style: { opacity: 0.8, fontSize: "12px" }, children: (ftpProfile.user ? ftpProfile.user + "@" : "") + ftpProfile.host + ":" + ftpProfile.port }),
                      jsx.jsx("span", { style: { opacity: 0.75, fontSize: "12px" }, children: "→ " + ftpProfile.remoteRoot }),
                      // A deploy-állapot EGY rövid elemként, a fejléc-sorban: a
                      // magyarázat (miért ez a blokk, mit jelent a szám) CSAK
                      // gyorstippben — a panel nem foglal helyet többosoros
                      // tájékoztatással (2026-11-29, felhasználói elv).
                      jsx.jsx("span", {
                        title: deploy.hint,
                        style: { opacity: 0.8, fontSize: "12px", whiteSpace: "nowrap" },
                        children: deploy.text
                      }),
                      jsx.jsx("button", {
                        type: "button",
                        onClick: function () { loadFtpPreview(ftpProfile.id); },
                        style: { border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", borderRadius: "7px", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", padding: "1px 8px" },
                        children: "⟳ " + t("gitFtpRefreshPreview")
                      })
                    ]
                  }),
                  ftpPreview === null
                    ? jsx.jsx("div", { style: { marginTop: "4px", opacity: 0.7 }, children: t("commonLoading") })
                    : ftpPreview.ok !== true
                      ? jsx.jsx("div", { style: { marginTop: "4px", color: "#ffb4ab" }, children: t("gitFtpPreviewError", { error: String(ftpPreview.error || "?") }) })
                      : ftpPreview.needsBaseline === true
                        ? jsx.jsxs("div", { style: { marginTop: "4px" }, children: [
                          jsx.jsx("div", { style: { opacity: 0.85 }, children: t("gitFtpNeedBaselineShort") }),
                          jsx.jsx("button", {
                            type: "button",
                            onClick: function () { runFtpBaseline(ftpProfile.id); },
                            style: { marginTop: "6px", border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", cursor: "pointer", font: "inherit", padding: "2px 10px" },
                            children: t("gitFtpSetBaseline")
                          })
                        ] })
                        : jsx.jsxs("div", { style: { marginTop: "4px" }, children: [
                          jsx.jsxs("div", { style: { display: "flex", gap: "12px", flexWrap: "wrap", opacity: 0.9, fontSize: "12px" }, children: [
                            jsx.jsx("span", { children: t("gitFtpUploadCount", { n: uploads.length }) }),
                            jsx.jsx("span", { children: t("gitFtpDeleteCount", { n: deletes.length }) }),
                            jsx.jsx("span", { children: t("gitFtpSizeCount", { size: ftpSize(totalBytes) }) }),
                            blockedCount > 0
                              ? jsx.jsx("span", { style: { opacity: 0.7 }, children: t("gitFtpBlockedCount", { n: blockedCount }) })
                              : null
                          ] }),
                          pending.length === 0
                            ? jsx.jsx("div", { style: { marginTop: "2px", opacity: 0.7 }, children: t("gitFtpNothing") })
                            : jsx.jsx("ul", {
                              style: { margin: "4px 0 0", padding: 0, listStyle: "none", maxHeight: "180px", overflow: "auto", fontSize: "12px" },
                              children: pending.slice(0, 200).map(function (file, index) {
                                return jsx.jsxs("li", {
                                  style: { display: "flex", gap: "6px", alignItems: "baseline" },
                                  children: [
                                    jsx.jsx("span", {
                                      style: { width: "62px", flex: "none", opacity: 0.75, color: file.action === "delete" ? "#fca5a5" : "inherit" },
                                      children: file.action === "delete" ? t("gitFtpDeleteLabel") : t("gitFtpUploadLabel")
                                    }),
                                    jsx.jsx("code", { style: { wordBreak: "break-all" }, children: file.path }),
                                    jsx.jsx("span", { style: { marginLeft: "auto", flex: "none", opacity: 0.6 }, children: file.size ? ftpSize(file.size) : "" })
                                  ]
                                }, String(file.path) + "#" + index);
                              })
                            }),
                          pending.length > 200
                            ? jsx.jsx("div", { style: { marginTop: "2px", opacity: 0.6, fontSize: "12px" }, children: t("gitFtpMoreFiles", { n: pending.length - 200 }) })
                            : null
                        ] })
                ]
              });
            })()
            : null,
          // ---------------------------------------------------------- GitHub
          jsx.jsxs("div", {
            style: { marginTop: "12px", paddingTop: "8px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))" },
            children: [
              jsx.jsxs("div", {
                style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
                children: [
                  jsx.jsx("strong", { children: t("ghTitle") }),
                  github.status === "ready" && githubBody && githubBody.ghInstalled === false
                    ? jsx.jsx("span", { style: { opacity: 0.8 }, children: t("ghNotInstalled") })
                    : null,
                  github.status === "ready" && githubBody && githubBody.ghInstalled === true
                    ? jsx.jsx("span", {
                      style: { opacity: 0.85 },
                      children: githubBody.authenticated ? t("ghLoggedIn") : t("ghNotLoggedIn")
                    })
                    : null,
                  jsx.jsx("button", {
                    type: "button",
                    onClick: loadGithub,
                    style: { border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", borderRadius: "7px", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", padding: "1px 8px" },
                    children: "⟳ " + t("ghRefresh")
                  })
                ]
              }),
              github.status === "ready" && githubBody && githubBody.ghInstalled === true && githubBody.authenticated === false
                ? jsx.jsxs("div", {
                  style: { marginTop: "6px" },
                  children: [
                    jsx.jsx("button", {
                      type: "button",
                      onClick: function () { runGithubAction({ action: "login" }); },
                      style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", cursor: "pointer", font: "inherit", padding: "3px 10px" },
                      children: t("ghLogin")
                    }),
                    jsx.jsx("div", { style: { opacity: 0.7, marginTop: "4px" }, children: t("ghLoginHint") })
                  ]
                })
                : null,
              github.status === "ready" && githubBody && githubBody.authenticated === true
                ? jsx.jsxs("div", {
                  style: { marginTop: "6px", display: "flex", flexDirection: "column", gap: "6px" },
                  children: [
                    jsx.jsxs("div", {
                      style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" },
                      children: [
                        jsx.jsx("span", { style: { opacity: 0.7 }, children: t("ghPickRepo") }),
                        jsx.jsx("select", {
                          value: pickedRepo,
                          onChange: function (event) { setPickedRepo(event.currentTarget.value); },
                          style: { minWidth: "220px", padding: "2px 6px", borderRadius: "6px", background: "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.9))", color: "inherit", border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", font: "inherit" },
                          children: [jsx.jsx("option", { value: "", children: "—" })].concat(
                            githubRepos.map(function (repo) {
                              return jsx.jsx("option", {
                              value: repo.name,
                              children: repo.name + " (" + ((repo.visibility || "").toLowerCase() === "private" ? t("gitPrivateShort") : t("gitPublicShort")) + ")"
                            }, repo.name);
                            })
                          )
                        }),
                        jsx.jsx("button", {
                          type: "button",
                          disabled: pickedRepo === "" || !props.root,
                          onClick: function () { runGithubAction({ action: "connect", root: props.root, repo: pickedRepo }); },
                          style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", cursor: "pointer", font: "inherit", padding: "2px 10px" },
                          children: t("ghConnect")
                        })
                      ]
                    }),
                    jsx.jsxs("div", {
                      style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" },
                      children: [
                        jsx.jsx("span", { style: { opacity: 0.7 }, children: t("ghCreateRepo") }),
                        jsx.jsx("input", {
                          type: "text",
                          value: newName,
                          placeholder: t("ghRepoName"),
                          onChange: function (event) { setNewName(event.currentTarget.value); },
                          style: { width: "160px", padding: "2px 6px", borderRadius: "6px", background: "transparent", color: "inherit", border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", font: "inherit" }
                        }),
                        jsx.jsxs("label", {
                          style: { display: "inline-flex", gap: "4px", alignItems: "center", opacity: 0.85 },
                          children: [
                            jsx.jsx("input", { type: "checkbox", checked: privateRepo, onChange: function (event) { setPrivateRepo(event.currentTarget.checked); } }),
                            privateRepo ? t("gitPrivateShort") : t("gitPublicShort")
                          ]
                        }),
                        jsx.jsx("button", {
                          type: "button",
                          disabled: newName === "" || !props.root,
                          onClick: function () {
                            runGithubAction({
                              action: "create",
                              root: props.root,
                              name: newName,
                              visibility: privateRepo ? "private" : "public"
                            });
                          },
                          style: { border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))", color: "inherit", cursor: "pointer", font: "inherit", padding: "2px 10px" },
                          children: t("ghCreate")
                        })
                      ]
                    })
                  ]
                })
                : null,
              action && action.status !== "working"
                ? jsx.jsx("div", {
                  // A végleges üzenet EGYSZER, itt jelenik meg (a fenti sor csak a
                  // folyamatjelzést mutatja) — a hosszú hiba/napló-részlet ide fér be.
                  style: { marginTop: "6px", opacity: action.status === "error" ? 0.95 : 0.8, color: action.status === "error" ? "#ffb4ab" : action.status === "done" ? "#86efac" : "inherit", whiteSpace: "pre-wrap" },
                  children: (action.status === "done" ? "✔ " : action.status === "error" ? "✕ " : "") + (action.message || "")
                })
                : null
            ]
          })
        ]
      });
    });

    /**
     * SSH panel: the user's SSH setup — config aliases, key files with their
     * fingerprints, and the known-hosts count. The key material never leaves the
     * host; only names and fingerprints travel to the browser.
     */
    var SshPanel = react.memo(function SshPanel(props) {
      var t = props.t;
      var state = react.useState({ status: "loading" });
      var data = state[0];
      var setData = state[1];

      // One test result per connection alias, so several rows can be checked
      // without the panel forgetting the earlier answers.
      var testState = react.useState({});
      var tests = testState[0];
      var setTests = testState[1];

      // Built-in editor for ~/.ssh/config. `content` is null while the editor is
      // closed, which keeps the panel compact until it is actually needed.
      var editorState = react.useState(null);
      var editor = editorState[0];
      var setEditor = editorState[1];

      function setTest(host, value) {
        setTests(function (previous) {
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          next[host] = value;
          return next;
        });
      }

      function refresh() {
        return fetch("/ui-extras/ssh", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            setData(body && body.ok === true ? { status: "ready", body: body } : { status: "error", error: (body && body.error) || "?" });
          })
          .catch(function (error) {
            setData({ status: "error", error: String(error && error.message ? error.message : error) });
          });
      }

      react.useEffect(function () {
        var alive = true;
        fetch("/ui-extras/ssh", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (alive) setData(body && body.ok === true ? { status: "ready", body: body } : { status: "error", error: (body && body.error) || "?" });
          })
          .catch(function (error) {
            if (alive) setData({ status: "error", error: String(error && error.message ? error.message : error) });
          });
        return function () { alive = false; };
      }, []);

      // A live session can also end on its own (the remote closes it, the
      // network drops). Poll the session list so the row stops claiming the
      // connection is open when it is not.
      react.useEffect(function () {
        var timer = setInterval(function () {
          fetch("/ui-extras/ssh?action=sessions", { headers: { Accept: "application/json" } })
            .then(function (response) { return response.json(); })
            .then(function (body) {
              if (!body || body.ok !== true) return;
              setData(function (previous) {
                if (!previous || previous.status !== "ready") return previous;
                return { status: "ready", body: Object.assign({}, previous.body, { sessions: body.sessions }) };
              });
            })
            .catch(function () { });
        }, 15000);
        return function () { clearInterval(timer); };
      }, []);

      /** Try one alias over SSH and keep the answer on that row. */
      function testConnection(host) {
        setTest(host, { status: "working" });
        fetch("/ui-extras/ssh?action=test&host=" + encodeURIComponent(host), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setTest(host, { status: "ok", message: body.output || t("sshTestOk") });
            } else {
              setTest(host, { status: "error", message: (body && body.error) || "?", hint: body && body.hint });
            }
          })
          .catch(function (error) {
            setTest(host, { status: "error", message: String(error && error.message ? error.message : error) });
          });
      }

      /**
       * Open or close a LIVE session for one alias.
       *
       * A test answers one question and exits; a session stays open until it is
       * closed here, which is what makes "disconnect" mean something. The row
       * shows the pid and the start time, so an open channel is always visible
       * instead of running unnoticed in the background.
       */
      function toggleSession(host, live) {
        setTest(host, { status: "working" });
        fetch("/ui-extras/ssh?action=" + (live ? "disconnect" : "connect") + "&host=" + encodeURIComponent(host),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setTest(host, { status: "ok", message: body.output || (live ? t("sshDisconnected") : t("sshConnected")) });
            } else {
              setTest(host, { status: "error", message: (body && body.error) || "?" });
            }
            // Refresh so the row's live state follows the answer.
            refresh();
          })
          .catch(function (error) {
            setTest(host, { status: "error", message: String(error && error.message ? error.message : error) });
          });
      }

      /** Open the editor with whatever the config holds right now. */
      function openEditor() {
        setEditor({ status: "loading", content: "", path: "" });
        fetch("/ui-extras/ssh?action=config", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) setEditor({ status: "ready", content: body.content, path: body.path, exists: body.exists === true });
            else setEditor({ status: "error", content: "", path: "", error: (body && body.error) || "?" });
          })
          .catch(function (error) {
            setEditor({ status: "error", content: "", path: "", error: String(error && error.message ? error.message : error) });
          });
      }

      /** Save the editor content and refresh the panel from the new file. */
      function saveEditor() {
        if (!editor) return;
        setEditor({ status: "saving", content: editor.content, path: editor.path, exists: editor.exists });
        fetch("/ui-extras/ssh?action=save&content=" + encodeURIComponent(editor.content), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setEditor({ status: "saved", content: editor.content, path: body.path || editor.path, output: body.output });
              refresh();
            } else {
              setEditor({ status: "error", content: editor.content, path: editor.path, error: (body && body.error) || "?" });
            }
          })
          .catch(function (error) {
            setEditor({ status: "error", content: editor.content, path: editor.path, error: String(error && error.message ? error.message : error) });
          });
      }

      var body = data.status === "ready" ? data.body : null;
      var rowStyle = { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" };
      var smallButton = {
        border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.22))",
        borderRadius: "7px",
        background: "var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.06))",
        color: "inherit",
        cursor: "pointer",
        font: "inherit",
        padding: "1px 8px"
      };

      return jsx.jsxs("div", {
        "data-dsh-ui-extras": "ssh-panel",
        style: {
          position: "fixed",
          top: "56px",
          right: "12px",
          zIndex: 700,
          maxHeight: "calc(100vh - 220px)",
          // The editor needs room for a multi-line document; the read-only view
          // stays a small overlay.
          width: editor ? "min(760px, 95vw)" : "min(560px, 90vw)",
          maxHeight: editor ? "80vh" : "60vh",
          overflowY: "auto",
          padding: "10px 12px",
          border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))",
          borderRadius: "10px",
          background: "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.98))",
          color: "var(--dsw-alias-label-primary, #e8eaed)",
          boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
          fontSize: "12px",
          lineHeight: "18px",
          textAlign: "left"
        },
        children: [
          jsx.jsxs("div", {
            style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" },
            children: [
              jsx.jsx("strong", { children: t("sshTitle") }),
              jsx.jsxs("span", { style: { display: "inline-flex", gap: "6px", alignItems: "center" }, children: [
                jsx.jsx("button", {
                  type: "button",
                  title: t("sshEditConfigHint"),
                  onClick: openEditor,
                  style: smallButton,
                  children: "✎ " + t("sshEditConfig")
                }),
                jsx.jsx("button", {
                  type: "button",
                  onClick: props.onClose,
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                  children: "✕"
                })
              ] })
            ]
          }),
          data.status === "loading" ? jsx.jsx("div", { children: t("balanceLoading") }) : null,
          data.status === "error" ? jsx.jsx("div", { children: t("gitError") + data.error }) : null,
          body && body.exists === false ? jsx.jsx("div", { children: t("sshNoDirectory") + " " + body.directory }) : null,
          body && body.exists
            ? jsx.jsxs("div", {
              children: [
                jsx.jsx("div", { style: { opacity: 0.7, marginBottom: "6px" }, children: t("sshDirectory") + " " + body.directory }),
                jsx.jsx("div", { style: { fontWeight: 600, marginTop: "4px" }, children: t("sshConnections") + " (" + body.connections.length + ")" }),
                body.connections.length === 0
                  ? jsx.jsx("div", { style: { opacity: 0.7 }, children: t("sshNoConnections") })
                  : jsx.jsx("ul", {
                    style: { margin: "2px 0 8px", padding: 0, listStyle: "none" },
                    children: body.connections.map(function (connection) {
                      var test = tests[connection.host];
                      // Testing and connecting need an address: an alias with no
                      // HostName is a pattern block (for example `Host *`), not a
                      // target.
                      var target = connection.hostName || null;
                      var session = (body.sessions || []).filter(function (item) { return item.alias === connection.host; })[0] || null;
                      var live = session !== null && session.live === true;
                      return jsx.jsxs("li", {
                        style: { marginBottom: "4px" },
                        children: [
                          jsx.jsxs("div", {
                            style: rowStyle,
                            children: [
                              jsx.jsx("code", { style: { color: "var(--dsw-alias-label-primary, #f9fafb)" }, children: connection.host }),
                              jsx.jsx("span", { style: { opacity: 0.7 }, children: (connection.user ? connection.user + "@" : "") + (connection.hostName || "") + (connection.port ? ":" + connection.port : "") }),
                              // A live session is the state the user can act on,
                              // so its button comes first and is clearly labelled.
                              jsx.jsx("button", {
                                type: "button",
                                disabled: target === null || (test && test.status === "working"),
                                title: target === null ? t("sshTestNoHostName") : live ? t("sshDisconnectHint") : t("sshConnectHint"),
                                onClick: function () { toggleSession(connection.host, live); },
                                style: target === null
                                  ? Object.assign({}, smallButton, { opacity: 0.45, cursor: "not-allowed" })
                                  : live
                                    ? Object.assign({}, smallButton, { borderColor: "var(--dsw-alias-state-success-secondary, rgba(134,239,172,0.6))" })
                                    : smallButton,
                                children: test && test.status === "working"
                                  ? t("sshWorking")
                                  : live ? "■ " + t("sshDisconnect") : "● " + t("sshConnect")
                              }),
                              jsx.jsx("button", {
                                type: "button",
                                disabled: target === null || (test && test.status === "working"),
                                title: target === null ? t("sshTestNoHostName") : t("sshTestHint"),
                                onClick: function () { testConnection(connection.host); },
                                style: target === null
                                  ? Object.assign({}, smallButton, { opacity: 0.45, cursor: "not-allowed" })
                                  : smallButton,
                                children: t("sshTest")
                              }),
                              live
                                ? jsx.jsx("span", { style: { color: "#86efac", opacity: 0.9 }, children: t("sshSessionLive") + " (pid " + session.pid + ")" })
                                : null
                            ]
                          }),
                          test
                            ? jsx.jsxs("div", {
                              style: {
                                marginLeft: "12px",
                                whiteSpace: "pre-wrap",
                                color: test.status === "error" ? "#fca5a5" : test.status === "ok" ? "#86efac" : "inherit",
                                opacity: test.status === "working" ? 0.7 : 0.95
                              },
                              children: [
                                test.status === "ok" ? "✔ " : test.status === "error" ? "✕ " : "⏳ ",
                                test.message || "",
                                test.hint ? jsx.jsx("div", { style: { opacity: 0.8, marginTop: "2px" }, children: "ℹ " + test.hint }) : null
                              ]
                            })
                            : null
                        ]
                      }, connection.host);
                    })
                  }),
                jsx.jsx("div", { style: { fontWeight: 600 }, children: t("sshKeys") + " (" + body.keys.length + ")" }),
                body.keys.length === 0
                  ? jsx.jsx("div", { style: { opacity: 0.7 }, children: t("sshNoKeys") })
                  : jsx.jsx("ul", {
                    style: { margin: "2px 0 8px", padding: 0, listStyle: "none" },
                    children: body.keys.map(function (key) {
                      return jsx.jsxs("li", {
                        style: rowStyle,
                        children: [
                          jsx.jsx("code", { style: { color: "var(--dsw-alias-label-primary, #f9fafb)" }, children: key.name }),
                          jsx.jsx("span", { style: { opacity: 0.6, overflow: "hidden", textOverflow: "ellipsis" }, children: key.fingerprint || "?" })
                        ]
                      }, key.name);
                    })
                  }),
                jsx.jsx("div", { style: { opacity: 0.8 }, children: t("sshKnownHosts") + " " + body.knownHosts }),
                body.agentKeys && body.agentKeys.length > 0
                  ? jsx.jsxs("div", {
                    children: [
                      jsx.jsx("div", { style: { fontWeight: 600, marginTop: "6px" }, children: t("sshAgentKeys") }),
                      jsx.jsx("ul", {
                        style: { margin: "2px 0 0", padding: 0, listStyle: "none" },
                        children: body.agentKeys.map(function (line, index) {
                          return jsx.jsx("li", { style: { opacity: 0.75 }, children: line }, index);
                        })
                      })
                    ]
                  })
                  : null,
                // ------------------------------------------------- editor
                editor === null
                  ? null
                  : jsx.jsxs("div", {
                    style: { marginTop: "10px", paddingTop: "8px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))" },
                    children: [
                      jsx.jsxs("div", {
                        style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "4px" },
                        children: [
                          jsx.jsx("strong", { children: t("sshEditorTitle") }),
                          jsx.jsx("code", { style: { opacity: 0.65 }, children: editor.path || "~/.ssh/config" })
                        ]
                      }),
                      editor.status === "loading"
                        ? jsx.jsx("div", { children: t("balanceLoading") })
                        : jsx.jsxs("div", {
                          children: [
                            jsx.jsx("textarea", {
                              value: editor.content,
                              spellCheck: false,
                              rows: 12,
                              onChange: function (event) {
                                var value = event.currentTarget.value;
                                setEditor(function (previous) {
                                  return Object.assign({}, previous, { content: value, status: "ready", output: null, error: null });
                                });
                              },
                              style: {
                                width: "100%",
                                boxSizing: "border-box",
                                minHeight: "180px",
                                resize: "vertical",
                                padding: "6px 8px",
                                borderRadius: "8px",
                                border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))",
                                background: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.35))",
                                color: "var(--dsw-alias-label-primary, #e8eaed)",
                                fontFamily: "Consolas, 'Cascadia Mono', monospace",
                                fontSize: "12px",
                                lineHeight: "16px",
                                whiteSpace: "pre"
                              }
                            }),
                            jsx.jsxs("div", {
                              style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "6px" },
                              children: [
                                jsx.jsx("button", {
                                  type: "button",
                                  disabled: editor.status === "saving",
                                  onClick: saveEditor,
                                  style: smallButton,
                                  children: editor.status === "saving" ? t("sshSaving") : t("save")
                                }),
                                jsx.jsx("button", {
                                  type: "button",
                                  onClick: function () { setEditor(null); },
                                  style: smallButton,
                                  children: t("sshEditorClose")
                                }),
                                jsx.jsx("span", { style: { opacity: 0.6 }, children: t("sshEditorHint") }),
                                editor.output
                                  ? jsx.jsx("span", { style: { color: "#86efac", whiteSpace: "pre-wrap" }, children: "✔ " + editor.output })
                                  : null,
                                editor.error
                                  ? jsx.jsx("span", { style: { color: "#fca5a5", whiteSpace: "pre-wrap" }, children: "✕ " + editor.error })
                                  : null
                              ]
                            })
                          ]
                        })
                    ]
                  })
              ]
            })
            : null
        ]
      });
    });

    /**
     * The terminal panel's own remembered layout.
     *
     * The right sidebar remembers its column arrangement, but not what OUR panel
     * was doing inside it: which terminal was selected, which one was expanded,
     * and the output filter. Those used to live in browser local storage, which
     * turned out to be the wrong place: every window generation gets a fresh
     * WebView2 profile directory, and each profile carries its own local storage,
     * so the layout was lost exactly when it was needed. The host keeps it
     * instead, in state/panel-layout.json, keyed by workspace.
     */
    var LAYOUT_ROUTE = "/ui-extras/layout";

    /**
     * How many terminal panels this page has mounted, counted for the host log.
     *
     * A panel that remounts (a fresh component identity per render is the usual
     * cause) starts over — including any per-mount "open one shell" step — so the
     * count in the log is what distinguishes "the panel came back" from "the panel
     * never went away".
     */
    var panelMounts = 0;

    /**
     * Whether a panel's own element is really on screen.
     *
     * A docked tab that is not the active one stays mounted but hidden, and a
     * hidden panel must not start processes or write heartbeats. `offsetParent`
     * is null for a `display:none` branch and for a detached node, which is
     * exactly the distinction needed; a fixed-position element reports null too,
     * so the bounding box is the second opinion.
     */
    function panelOnScreen(node) {
      try {
        if (!node || !node.isConnected) return false;
        var box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      } catch (error) {
        return false;
      }
    }

    /** Remembered layouts by workspace, filled from the host. */
    var terminalPrefsCache = {};

    /**
     * The terminal panel's monospace stack.
     *
     * A terminal has a natural typeface and this is it: Cascadia Mono is the
     * Windows Terminal default, Consolas/Menlo cover older machines, and the
     * generic `monospace` is the floor. It starts with `ui-monospace` so every
     * platform resolves to its own terminal font before any fallback.
     */
    var TERMINAL_FONT = "ui-monospace, 'Cascadia Mono', 'Cascadia Code', Consolas, Menlo, 'DejaVu Sans Mono', monospace";

    /** The faces the panel offers, in the order the font button cycles them. */
    var FONT_OPTIONS = [
      { id: "default", label: "Rendszer", font: TERMINAL_FONT },
      { id: "cascadia", label: "Cascadia Mono", font: "'Cascadia Mono', 'Cascadia Code', Consolas, monospace" },
      { id: "consolas", label: "Consolas", font: "Consolas, 'Courier New', monospace" },
      { id: "courier", label: "Courier New", font: "'Courier New', Courier, monospace" }
    ];

    /** The sizes the size button cycles, in pixels. */
    var SIZE_OPTIONS = [10, 11, 11.5, 12, 12.5, 13, 14, 15, 16];

    /**
     * The terminal's own paper, in BOTH schemes.
     *
     * A console paints its own surface instead of borrowing the panel's, but it
     * still has to follow the app: a black canvas in light mode is a hole in the
     * window, and the one dark pass this panel had first was heavier than the
     * surface it sits in. So each palette stays one small step away from the app's
     * own background, in the direction the theme already points — a shade darker
     * than the panel in dark mode, a shade deeper than the panel in light mode —
     * instead of being black or white in its own right.
     *
     * `surface` is the output window itself, `card` the frame around it, `chrome`
     * the header, the directory line and the input row.
     */
    var TERM_PALETTES = {
      dark: {
        surface: "#101216",
        card: "#14171b",
        chrome: "#1b1f26",
        border: "rgba(255,255,255,0.10)",
        borderActive: "rgba(255,255,255,0.26)",
        text: "#d7dade",
        handle: "rgba(255,255,255,0.30)",
        accent: "#fbbf24",
        danger: "#ffb4ab",
        ok: "#86efac",
        fail: "#fca5a5"
      },
      light: {
        surface: "#f3f5f7",
        card: "#eef1f4",
        chrome: "#e5e9ee",
        border: "rgba(0,0,0,0.12)",
        borderActive: "rgba(0,0,0,0.30)",
        text: "#1f2328",
        handle: "rgba(0,0,0,0.22)",
        accent: "#b45309",
        danger: "#b91c1c",
        ok: "#15803d",
        fail: "#b91c1c"
      }
    };

    /** The theme service, published by `apply(ctx)`; the palette's last resort. */
    var themeServiceRef = { current: null };

    /**
     * A session-szolgáltatás, `apply(ctx)`-ben publikálva.
     *
     * Az alügynök-fül innen hívja a `openSubagent(address)` /
     * `refreshSubagents(parentSessionId)` metódusokat — ez a gyári
     * `dsh-client-ui-subagent` által használt hivatalos út.
     */
    var sessionsServiceRef = { current: null };

    /**
     * Which colour scheme the app is painting right now.
     *
     * The DOM is asked first, because it is the thing being corrected: the theme
     * presenter writes the resolved scheme onto the document
     * (`html.style.colorScheme`, plus `body[data-ds-dark-theme]` while dark) and
     * that is what every token on the page already follows. The theme service is
     * the fallback for the moment before the presenter runs, and `dark` is the
     * last resort — the panel's own host chrome is dark by default.
     * @returns "light" or "dark", never undefined.
     */
    function currentColorScheme() {
      try {
        var root = document.documentElement;
        var declared = root && root.style ? String(root.style.colorScheme || "").trim().toLowerCase() : "";
        if (declared === "light" || declared === "dark") return declared;
        var body = document.body;
        if (body && typeof body.hasAttribute === "function") {
          if (body.hasAttribute("data-ds-dark-theme")) return "dark";
        }
        var service = themeServiceRef.current;
        var snapshot = service && typeof service.getTheme === "function" ? service.getTheme() : null;
        var active = snapshot && snapshot.active;
        var scheme = active && (active.colorScheme || active.id);
        if (scheme === "light" || scheme === "dark") return scheme;
        // No marker anywhere: the app boots dark, and a missing attribute is how
        // light mode looks on a page that HAS booted.
        if (body && typeof body.hasAttribute === "function") return "light";
      } catch (error) { }
      return "dark";
    }

    /** The palette for a scheme, with the dark one as the safe answer. */
    function terminalPalette(scheme) {
      return scheme === "light" ? TERM_PALETTES.light : TERM_PALETTES.dark;
    }

    /**
     * The reader's own terminal appearance, shared by every workspace.
     *
     * Deliberately not part of the per-workspace layout: the face and the size are
     * about this person's eyes and screen, not about one project, so they are
     * stored once in localStorage.
     */
    var FONT_PREF_KEY = "dsh-ui-extras.terminalFont";

    /**
     * How the input line echoes what is typed — the rule every terminal follows.
     *
     * A terminal echoes ordinary typing and stops echoing the moment a program
     * asks for a password (`sudo`, `ssh`, `git`, `npm login`): the console host
     * switches the echo off, so nothing of the secret ever reaches the screen.
     * This panel has no console host to switch off — the process only ever sees a
     * pipe — so the same behaviour has to be built from two parts:
     *
     *   * by default the field ECHOES (`type="text"`), which is what a terminal
     *     does: the command you type stays readable while you type it;
     *   * the moment the output's LAST line asks for a secret, the field masks
     *     itself (`type="password"`), and the 🙈/👁 button is the reader's one-off
     *     override — to peek at a long path, or to hide a secret that arrived
     *     through a prompt the panel could not recognise.
     *
     * The earlier build had this exactly BACKWARDS: the field was masked for every
     * keystroke and, once echoing was switched on, a password typed into it was
     * shown in clear — the two behaviours a terminal never has. The choice is
     * therefore deliberately NOT remembered in localStorage: a stored "reveal" is
     * precisely how a password ends up on screen days later, and a stored "hide"
     * is what made every ordinary command unreadable.
     */
    var OLD_ECHO_PREF_KEY = "dsh-ui-extras.terminalEcho"; // "1" = reveal everything

    /** Drop the obsolete reveal/hide preference; it inverted the whole idea. */
    function forgetOldEchoPref() {
      try {
        window.localStorage.removeItem(OLD_ECHO_PREF_KEY);
      } catch (error) { }
    }

    /**
     * Whether the line the process is sitting on asks for a SECRET.
     *
     * Two things make a line a PROMPT rather than a log line: the secret word has
     * to be near the END of it, and it has to end where the answer would go
     * (`:` or `>`, the punctuation a prompt uses). `npm WARN ... token expired` is
     * a log line, and masking ordinary typing because some log mentioned a token
     * is worse than not masking at all. A line ending in `?` is a yes/no QUESTION
     * about a password, whose answer is "y", not the password itself, so it is not
     * a secret prompt either. Only the LAST line is checked, because only the last
     * line can be the prompt the cursor is standing on. Words are matched in both
     * languages the panel ships.
     */
    var SECRET_PROMPT_SHAPE = /(?:pass(?:word|phrase|wd)|jelsz[óo]|\bpin\b|secret|token|api[-_ ]?key)[^\n>]{0,40}[:>]\s*$/iu;

    function looksLikeSecretPrompt(line) {
      var text = String(line || "").trim();
      if (text === "") return false;
      return SECRET_PROMPT_SHAPE.test(text);
    }

    function readFontPrefs() {
      var fallback = { font: 0, size: Math.max(0, SIZE_OPTIONS.indexOf(12)) };
      try {
        var raw = window.localStorage.getItem(FONT_PREF_KEY);
        if (raw === null) return fallback;
        var parsed = JSON.parse(raw);
        var font = Number(parsed && parsed.font);
        var size = Number(parsed && parsed.size);
        return {
          font: isFinite(font) ? Math.max(0, Math.min(FONT_OPTIONS.length - 1, Math.round(font))) : fallback.font,
          size: isFinite(size) ? Math.max(0, Math.min(SIZE_OPTIONS.length - 1, Math.round(size))) : fallback.size
        };
      } catch (error) {
        return fallback;
      }
    }

    function writeFontPrefs(prefs) {
      try {
        window.localStorage.setItem(FONT_PREF_KEY, JSON.stringify(prefs));
      } catch (error) { }
    }

    /**
     * ANSI escape sequences, as they arrive in a piped terminal.
     *
     * Why this is stripped rather than rendered: a colour code written by a tool
     * (`vite`, `npm`, a watcher) reached the panel as literal text — the reader saw
     * small boxes like `[32m` in the middle of the output. Stripping is also the
     * honest reading of a NON-tty: the colour only exists for a console that can
     * show it, and this panel is not one.
     */
    var ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

    /**
     * Read one chunk into the lines it represents.
     *
     * A carriage return means "back to the start of this line" — a progress
     * spinner or a Vite log rewrites its own line that way, so treating `\r` as a
     * line break (the old behaviour) printed the same line several times.
     * @param clean - the text with its escape sequences already removed.
     * @param carry - the unfinished line of the previous chunk.
     * @returns the finished lines and the new unfinished tail.
     */
    function ingestTerminalText(clean, carry) {
      var lines = [];
      var pending = carry || "";
      for (var i = 0; i < clean.length; i++) {
        var ch = clean.charAt(i);
        if (ch === "\n") {
          lines.push(pending);
          pending = "";
          continue;
        }
        if (ch === "\r") {
          pending = "";
          continue;
        }
        if (ch === "\b") {
          pending = pending.slice(0, -1);
          continue;
        }
        pending += ch;
      }
      return { lines: lines, carry: pending };
    }

    /**
     * The rendered `<pre>` of every terminal, by run id.
     *
     * The tail-follow cannot live in the render: the scroll position has to be
     * set AFTER the new text is in the DOM, which is what a `useEffect` keyed on
     * the output gives — and the element itself is needed for that.
     */
    var outputNodes = { current: {} };

    /** True while the reader is watching the tail, false once they scroll up. */
    var followTail = { current: true };
    /** The remembered layout of one workspace; empty until the host answers. */
    function readTerminalPrefs(workspace) {
      if (!workspace) return {};
      var cached = terminalPrefsCache[workspace];
      return cached && typeof cached === "object" ? cached : {};
    }

    function applyTerminalPrefs(workspace, prefs) {
      if (!workspace || !prefs || typeof prefs !== "object") return;
      terminalPrefsCache[workspace] = prefs;
    }

    /**
     * Write layout fields to the host.
     *
     * One request per field rather than a whole-document save, so a request
     * already in flight can never overwrite a newer field with an older copy.
     */
    function writeTerminalPrefs(workspace, patch) {
      if (!workspace) return;
      var current = readTerminalPrefs(workspace);
      applyTerminalPrefs(workspace, Object.assign({}, current, patch));
      Object.keys(patch).forEach(function (key) {
        fetch(LAYOUT_ROUTE + "?workspace=" + encodeURIComponent(workspace) +
          "&key=" + encodeURIComponent(key) + "&value=" + encodeURIComponent(JSON.stringify(patch[key])),
          { headers: { Accept: "application/json" } }).catch(function () { });
      });
    }

    /** Fetch one workspace's layout into the cache; resolves with it. */
    function loadPanelLayout(workspace) {
      if (!workspace) return Promise.resolve({});
      return fetch(LAYOUT_ROUTE + "?workspace=" + encodeURIComponent(workspace), { headers: { Accept: "application/json" } })
        .then(function (response) { return response.json(); })
        .then(function (body) {
          if (body && body.ok === true && body.layout) {
            applyTerminalPrefs(workspace, body.layout);
            return body.layout;
          }
          return {};
        })
        .catch(function () { return {}; });
    }

    /** Remember one layout field of a workspace. */
    function savePanelLayout(workspace, patch) {
      writeTerminalPrefs(workspace, patch);
    }

    // ------------------------------------------------------------- terminal intent
    //
    // What the terminal tab needs from this file is not "persistence" — the right
    // Sidebar is PER SESSION, so a new workflow cannot inherit a tab — but a
    // remembered INTENT plus one action that honours it. These are the two keys
    // that carry it, in the workspace's layout document (state\panel-layout.json).
    //
    // 'terminalWanted' is the reader's intent ("a terminal belongs on screen in
    // this project"). Nothing infers it from a timer: a value that only decays is
    // how the earlier build mistook a live panel for a closed one.
    var TERMINAL_WANT_KEY = "terminalWanted";
    // Whether the reader left the column collapsed to its rail, so a re-opened tab
    // can put the column back the way they had it.
    var TERMINAL_RAIL_KEY = "terminalRail";

    /**
     * The intent as this PAGE holds it.
     *
     * In memory because a session switch has to be answered at once, with no
     * round-trip and no guess about which workspace the answer belongs to; and
     * mirrored into the layout document so a page reload or an app restart can
     * read it back.
     */
    var terminalIntent = { want: false, rail: false, known: false };
    // A visszaállítás (openTab) átmenetileg kinyitja a sávot, ami a body
    // mount-kor futó `rememberTerminalIntent`-tel FELÜLÍRNÁ a betöltött vasúti
    // állapotot — így a panel a következő tickre már „kinyitva" maradt. Ez az
    // időbélyeg őrzi, hogy a restore ablakban ne írjuk felül a rail értéket.
    var terminalRestoreUntil = 0;

    // ── PÁNKÉNTI PILLANATKÉP (2026-10-22) ──────────────────────────────────
    // MIÉRT: a fenti 'terminalWanted' a MUNKATERÜLET layout-dokumentumában él,
    // és csak akkor íródik, amikor a terminál megnyílik — a bezárás soha nem
    // kerül bele. Ezért az a jelentése: „ebben a projektben VALAHA nyitottak
    // terminált", nem az, hogy kilépéskor nyitva volt-e. Következmény: aki
    // egyszer megnyitotta, annál minden indításnál visszajött — minden olyan
    // panelen, amely ugyanazt a munkaterületet mutatta.
    //
    // A helyes jel az, ami KILÉPÉSKOR tényleg a képernyőn volt. Ezt panelek
    // szerint kell tárolni, és erre a localStorage a pontos eszköz: minden
    // panel saját WebView2-profilt használ (state\webview2\pane-N), tehát a
    // localStorage panelek szerinti, és túléli az alkalmazás újraindítását is.
    var TERMINAL_EXIT_SNAPSHOT_KEY = "dsh-ui-extras:terminal-at-exit";
    // A jobb oldali sáv vasútra csukott állapota PÁNENKÉNT. A munkaterületi
    // `terminalRail` MEGOSZTOTT a panelek között, ezért egy kiterjesztett panel
    // `rail=false` értéke felülírta a többi, vasútra csukott panel értékét, és
    // induláskor azok is kinyíltak — ezért kell külön, panelekre bontott kulcs.
    var TERMINAL_EXIT_RAIL_KEY = "dsh-ui-extras:terminal-at-exit-rail";

    /** Mit mutatott EZ a panel kilépéskor: true/false, vagy null (még nincs adat). */
    function readPaneSnapshot() {
      try {
        var v = window.localStorage.getItem(TERMINAL_EXIT_SNAPSHOT_KEY);
        return v === null ? null : v === "1";
      } catch (error) {
        return null;
      }
    }

    /**
     * Ez a panel vasútra csukva hagyta-e a sávot kilépéskor: true/false, vagy
     * null, ha még nincs panelekre bontott mentés (ekkor a munkaterületi érték az
     * alap).
     */
    function readPaneRailSnapshot() {
      try {
        var v = window.localStorage.getItem(TERMINAL_EXIT_RAIL_KEY);
        return v === null ? null : v === "1";
      } catch (error) {
        return null;
      }
    }

    /** A pillanatnyi állapot rögzítése panelek szerint. */
    function writePaneSnapshot(present) {
      try {
        window.localStorage.setItem(TERMINAL_EXIT_SNAPSHOT_KEY, present ? "1" : "0");
      } catch (error) {
        // Privát mód / tiltott tároló: a viselkedés marad a régi (munkaterületi).
      }
    }

    /** A vasúti (összecsukott) állapot rögzítése panelek szerint. */
    function writePaneRailSnapshot(rail) {
      try {
        window.localStorage.setItem(TERMINAL_EXIT_RAIL_KEY, rail ? "1" : "0");
      } catch (error) {
        // Privát mód / tiltott tároló: a viselkedés marad a régi (munkaterületi).
      }
    }

    /** True once the page is unloading: its unmounts are not the reader's doing. */
    var pageGoingAway = false;

    /** The current session's id from a sessions service, or null. */
    function sessionIdOf(sessions) {
      try {
        if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return null;
        var snapshot = sessions.list.getSnapshot();
        if (!snapshot) return null;
        var id = snapshot.current;
        if (id === undefined || id === null) {
          var selected = snapshot.selected;
          id = typeof selected === "string" ? selected : (selected && selected.id);
        }
        if (id === undefined || id === null) id = snapshot.selectedId;
        return id === undefined || id === null ? null : String(id);
      } catch (error) {
        return null;
      }
    }

    /**
     * Is the terminal tab's body on screen?
     *
     * The body mounts exactly while the tab is open — including while the column
     * sits on its rail, which the framework keeps mounted and only slides away —
     * so this one probe answers "is the terminal there?" without reading the
     * framework's private layout.
     */
    function terminalPanelPresent() {
      try {
        return document.querySelector('[data-dsh-ui-extras="terminals"]') !== null;
      } catch (error) {
        return false;
      }
    }

    /**
     * Is the right column expanded? 'null' when its seat is not rendered at all.
     *
     * Both attributes are the framework's own: the panel carries
     * 'data-sidebar-right-panel' while it renders, and 'data-sidebar-right-open'
     * only while it is expanded.
     */
    function rightbarExpanded() {
      try {
        if (document.querySelector("[data-sidebar-right-panel]") === null) return null;
        return document.querySelector("[data-sidebar-right-open]") !== null;
      } catch (error) {
        return null;
      }
    }

    /** Record the intent in memory and in the workspace's layout document. */
    function rememberTerminalIntent(workspace, want, expanded) {
      terminalIntent.want = want === true;
      terminalIntent.known = true;
      var restoring = Date.now() < terminalRestoreUntil;
      if (!restoring && (expanded === true || expanded === false)) {
        terminalIntent.rail = expanded === false;
        // A vasúti állapotot PÁNENKÉNT is mentjük, nehogy egy másik panel
        // kiterjesztett sávja felülírja a következő indításkor.
        writePaneRailSnapshot(terminalIntent.rail);
      }
      if (!workspace) return;
      var patch = {};
      patch[TERMINAL_WANT_KEY] = terminalIntent.want ? 1 : 0;
      patch[TERMINAL_RAIL_KEY] = terminalIntent.rail ? 1 : 0;
      patch.terminalSeen = Math.floor(Date.now() / 1000);
      writeTerminalPrefs(workspace, patch);
    }

    /** Update just the rail half of the intent, and only when it changed. */
    function updateTerminalRail(workspace, rail) {
      // A restore ablakban a 2 mp-es poll se írja felül a betöltött állapotot.
      if (Date.now() < terminalRestoreUntil) return;
      if (rail === terminalIntent.rail) return;
      terminalIntent.rail = rail;
      writePaneRailSnapshot(rail);
      if (!workspace) return;
      var patch = {};
      patch[TERMINAL_RAIL_KEY] = rail ? 1 : 0;
      patch.terminalSeen = Math.floor(Date.now() / 1000);
      writeTerminalPrefs(workspace, patch);
    }

    /**
     * Read one workspace's persisted intent into memory (once per page load).
     *
     * A panel that mounted while this was in flight has already answered the
     * question from the reader's own action, and wins: the late answer only fills
     * in what is still unknown.
     */
    function loadTerminalIntent(workspace) {
      if (!workspace) return Promise.resolve(terminalIntent);
      return loadPanelLayout(workspace).then(function (layout) {
        // PÁNENKÉNTI vasúti állapot dönt. Ha még nincs panelekre bontott mentés
        // (első indítás a javítás után), ALAPBÓL ÖSSZECSUKVA indulunk: a
        // munkaterületi `terminalRail` MEGOSZTOTT a panelek között, ezért egy
        // másik panel kiterjesztett sávja korábban ezt a panelt is kihúzta.
        var paneRail = readPaneRailSnapshot();
        var rail = paneRail === null ? true : paneRail;
        if (!terminalIntent.known) {
          // A panel SAJÁT kilépéskori állapota dönt. Ha még nincs ilyen (ez az
          // első indítás a javítás után), ZÁRVA indulunk: a munkaterületi
          // 'terminalWanted' ugyanis csak azt jelenti, hogy „valaha nyitottak
          // itt terminált", és pont ez okozta, hogy minden panelen visszajött.
          // Egyszer meg kell nyitni ott, ahol kell — onnantól megjegyzi.
          var atExit = readPaneSnapshot();
          terminalIntent.want = atExit === null ? false : atExit;
          terminalIntent.rail = rail;
        }
        terminalIntent.known = true;
        return layout;
      });
    }

    /**
     * Drop the shell's prompt prefix from every line.
     *
     * A piped PowerShell still prints `PS C:\some\path> ` before each statement
     * and before each result line. That prefix is noise in a panel that already
     * shows the working directory, and stripping it is what makes the transcript
     * readable.
     */
    function stripPrompts(text) {
      if (!text) return "";
      return text.replace(/^PS\s+[^\r\n>]{1,260}>\s?/u, "");
    }

    /**
     * Remove ANSI escape sequences from one chunk.
     *
     * A piped console program still writes colour codes because it sees a
     * "terminal"; the panel has no colour model, so without this the codes show up
     * as the little boxes (`[32m`) the reader complained about. Anything that is
     * not an escape sequence is left exactly as it arrived.
     */
    function stripAnsi(text) {
      if (!text) return "";
      return String(text).replace(ANSI_PATTERN, "");
    }

    /** Open the terminal tab, ignoring a composition without the right sidebar. */
    function openTerminalTab(sidebarRight) {
      try {
        if (sidebarRight && typeof sidebarRight.openTab === "function") {
          sidebarRight.openTab(TERMINAL_KIND);
          return true;
        }
      } catch (error) {
        reportToHost("terminal tab failed", String(error && error.message ? error.message : error));
      }
      return false;
    }

    /**
     * Put the remembered column width back on the frame, once.
     *
     * The framework resets the column to its 45% default whenever the right panel
     * re-opens, so restoring the width at start-up is not enough: it has to happen
     * after the panel is shown as well. A handful of tries covers the render that
     * follows, and then it stops — re-applying it forever is what made the column
     * jump, and writing it while nobody asked is what made it look like the panel
     * resized itself.
     */

    /**
     * The right sidebar's resize handle, and the drag callback its React props carry.
     *
     * The column width is NOT the frame's grid value: the panel is drawn at the
     * layout store's own `rightbar` preference, and the grid only mirrors it — which
     * is why writing `grid-template-columns` had no visible effect at all while the
     * panel kept its 45% default and covered the conversation.
     *
     * The probe below is kept because it is how that was established: the handle's
     * React props carry only the pointer handlers, never the drag callback.
     */
    /**
     * Report what the handle element actually carries, once per page.
     *
     * The drag callback is NOT among the handle's props (only the pointer handlers
     * are), which is what this proves — calling the framework's pointer path is
     * therefore the way to set the width.
     */
    function probeHandleOnce() {
      try {
        var handle = document.querySelector('[data-side="rightbar"]');
        if (!handle) {
          reportToHost("terminal probe", "no handle element");
          return;
        }
        var keys = Object.keys(handle);
        var report = [];
        for (var i = 0; i < keys.length; i++) {
          if (keys[i].indexOf("__react") !== 0) continue;
          var value = handle[keys[i]];
          if (!value || typeof value !== "object") { report.push(keys[i].slice(0, 20) + "=non-object"); continue; }
          report.push(keys[i].slice(0, 20) + "{" + Object.keys(value).slice(0, 10).join("/") + "}");
        }
        reportToHost("terminal probe", "domKeys=" + String(keys.length) +
          " react=" + (report.length > 0 ? report.join(" ") : "none"));
      } catch (error) {
        reportToHost("terminal probe", "failed: " + String(error && error.message ? error.message : error));
      }
    }

    /** The right column's current width, as the framework actually draws it. */
    function rightbarColumnWidth() {
      try {
        var col = document.querySelector("[data-rightbar-col]");
        return col ? Math.round(col.getBoundingClientRect().width) : 0;
      } catch (error) {
        return 0;
      }
    }

    /**
     * Ask the framework's own resize path to set the column to `saved` pixels.
     *
     * The drag logic is NOT published on the handle's React props (its `onDrag`
     * belongs to the component, not to the host element), but the pointer handlers
     * are. A real `pointerdown` therefore starts the drag through the framework's
     * own code — capture included — and a synthetic `pointermove` on the captured
     * pointer then carries the delta, exactly like a user's drag. Nothing here
     * reaches into framework internals.
     */
    function dragColumnTo(saved, sign) {
      try {
        var handle = document.querySelector('[data-side="rightbar"]');
        if (!handle) return null;
        var current = rightbarColumnWidth();
        if (current < 240) return null;
        // `sign` lets the caller flip the direction after measuring that the first
        // attempt moved away from the target.
        var delta = (current - saved) * (typeof sign === "number" ? sign : 1);
        if (Math.abs(delta) < 4) return { from: current, to: current };
        var rect = handle.getBoundingClientRect();
        var x = rect.left + rect.width / 2;
        var y = rect.top + rect.height / 2;
        var base = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 };
        syntheticDrag = true;
        try {
          handle.dispatchEvent(new PointerEvent("pointerdown", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base)));
          // The framework computes `new = base - (moveX - downX)`, so moving the
          // pointer to `x + delta` asks for `current - delta = saved`. Sending
          // `x - delta` instead lands on `2*current - saved`, which is how a drag
          // once squeezed the column to a third of its width.
          handle.dispatchEvent(new PointerEvent("pointermove", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 1 }, base, { clientX: x + delta })));
          handle.dispatchEvent(new PointerEvent("pointerup", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 0 }, base, { clientX: x + delta })));
        } finally {
          // Cleared on the next tick: the width watcher sees the pointerup it must
          // ignore, and a real drag afterwards is still recorded.
          setTimeout(function () { syntheticDrag = false; }, 0);
        }
        return { from: current, to: saved };
      } catch (error) {
        reportToHost("terminal width", "drag failed: " + String(error && error.message ? error.message : error));
        return null;
      }
    }

    /**
     * Write the remembered width through the framework's own drag path, retrying
     * while the column and its handle settle. Stops as soon as the column measures
     * what was asked for, so it never fights the framework.
     */
    function applyRememberedWidth(workspace, tries) {
      if (widthRestoreState.started) return;
      widthRestoreState.started = true;
      var left = typeof tries === "number" ? tries : 30;

      function usePrefs(prefs) {
        var saved = Number(prefs.rightbarWidth || 0);
        reportToHost("terminal width", "workspace=" + String(workspace) +
          " keys=" + Object.keys(prefs).join("/") + " saved=" + String(saved));
        if (saved < 240) return;
        var attempt = 0;
        var lastSign = 1;
        var timer = setInterval(function () {
          attempt++;
          var current = rightbarColumnWidth();
          var done = false;
          if (current >= 240 && Math.abs(current - saved) < 6) {
            reportToHost("terminal width", "settled at " + String(current) + " (wanted " + String(saved) + ")");
            done = true;
          } else if (current > 0 && attempt <= 6) {
            // Verified, not assumed: the drag is sent, the column is measured again,
            // and a sign that moved it the wrong way is flipped on the next try.
            var before = current;
            var result = dragColumnTo(saved, lastSign);
            var after = rightbarColumnWidth();
            reportToHost("terminal width", "drag " + String(before) + " -> " + String(after) +
              " (wanted " + String(saved) + ", sign " + String(lastSign) + ")");
            if (after >= 240 && Math.abs(after - saved) > Math.abs(before - saved)) {
              lastSign = -lastSign;
              reportToHost("terminal width", "that moved away from the target; flipping direction");
            }
            if (result === null) done = true;
          } else {
            done = true;
          }
          if (done || attempt >= left) clearInterval(timer);
        }, 700);
      }

      // The cache is empty on a fresh page — the layout request is still in flight —
      // and returning early for that was exactly why the width never came back.
      var cached = readTerminalPrefs(workspace);
      if (cached && Number(cached.rightbarWidth || 0) >= 240) {
        usePrefs(cached);
        return;
      }
      fetch(LAYOUT_ROUTE + "?workspace=" + encodeURIComponent(workspace), { headers: { Accept: "application/json" } })
        .then(function (response) { return response.json(); })
        .then(function (body) {
          var layout = body && body.ok === true && body.layout ? body.layout : {};
          applyTerminalPrefs(workspace, layout);
          usePrefs(layout);
        })
        .catch(function () { });
    }

    var CmdPanel = react.memo(function CmdPanel(props) {
      var t = props.t;
      var workspace = props.workspace;
      var docked = props.docked === true;
      var prefs = readTerminalPrefs(workspace);

      // Proof that this component actually ran, and with what. The panel opening
      // while nothing appears can mean the tab body never rendered, and that is
      // invisible from the host without a line like this.
      var panelIdRef = react.useRef(null);
      if (panelIdRef.current === null) {
        panelMounts += 1;
        panelIdRef.current = String(panelMounts);
      }
      react.useEffect(function () {
        reportToHost("panel mounted", "docked=" + String(docked) +
          " panel=" + String(panelIdRef.current) +
          " propWorkspace=" + String(workspace) + " hostWorkspace=" + String(hostWorkspace));
      }, []);

      var state = react.useState({ status: "loading" });
      var data = state[0];
      var setData = state[1];

      // Several terminals at once. Each entry holds the server-side run id, the
      // output received so far and the server's own length counter, so a poll
      // returns only the new part.
      var termState = react.useState({});
      var terminals = termState[0];
      var setTerminals = termState[1];

      // Which terminal the command line targets, and which one is expanded.
      var activeState = react.useState(typeof prefs.active === "string" ? prefs.active : null);
      var activeId = activeState[0];
      var setActiveId = activeState[1];

      var zoomState = react.useState(typeof prefs.zoom === "string" ? prefs.zoom : null);
      var zoomId = zoomState[0];
      var setZoomId = zoomState[1];

      var inputState = react.useState("");
      var input = inputState[0];
      var setInput = inputState[1];

      var searchState = react.useState(typeof prefs.search === "string" ? prefs.search : "");
      var search = searchState[0];
      var setSearch = searchState[1];

      /**
       * The workspace FOLLOWS the pane's current Session.
       *
       * The tab body is mounted once and its injected props are captured at that
       * moment — `sessions` is a live service, but nothing re-renders the body
       * when the user switches conversation, which is how "npm run dev" ended up
       * running in the Harness's own directory: the panel kept the workspace it
       * resolved on its first render (the host fallback) while the Session in
       * front of the user had a different `cwd`, and the saved commands of the
       * real project never appeared because the panel asked the host for the
       * WRONG workspace's list.
       *
       * So the current selection is re-read on a timer and on every
       * focus/visibility change, and the panel moves with it. The order is:
       * the injected prop (a panel that was given a workspace keeps it), then the
       * Session's own `cwd` — the directory the conversation works in — then the
       * selected workspace, and the host's own directory only as the very last
       * resort, once the session list has genuinely nothing to say.
       */
      var liveState = react.useState(function () {
        return pickSessionWorkspace(props.sessions) || resolveWorkspace(props.sessions, null, props.workspaces, null);
      });
      var liveWorkspace = liveState[0];
      var setLiveWorkspace = liveState[1];
      var trackedWorkspace = react.useRef(liveWorkspace);
      trackedWorkspace.current = liveWorkspace;

      /**
       * Whether the session list has NOTHING to say yet.
       *
       * While it is still loading, the host's own directory would answer as the
       * fallback — and the panel would list and later run the WRONG project's
       * commands for that first second. An empty panel is honest; the wrong
       * project is not.
       */
      function sessionListPending() {
        try {
          if (!props.sessions || !props.sessions.list) return false;
          var snapshot = props.sessions.list.getSnapshot();
          if (!snapshot) return true;
          var ids = Array.isArray(snapshot.ids) ? snapshot.ids : Object.keys(snapshot.byId || {});
          // `phase` is the documented lifecycle field; when it is absent the
          // emptiness of the list is the only signal available.
          return ids.length === 0 && (snapshot.phase === undefined || snapshot.phase === "loading");
        } catch (error) {
          return false;
        }
      }

      react.useEffect(function () {
        var alive = true;
        function sync() {
          if (!alive) return;
          var next = pickSessionWorkspace(props.sessions) || resolveWorkspace(props.sessions, null, props.workspaces, null);
          if (next !== trackedWorkspace.current) {
            trackedWorkspace.current = next;
            setLiveWorkspace(next);
            reportToHost("terminal workspace", String(next));
          }
        }
        // The session list usually arrives a moment after the panel, and while it
        // is missing the panel correctly shows nothing — so the first seconds are
        // polled fast, then the loop settles into its steady second. The events
        // cover a switch that happened while the page was in the background.
        sync();
        var burst = setInterval(sync, 150);
        var settle = setTimeout(function () {
          clearInterval(burst);
          burst = setInterval(sync, 1000);
        }, 6000);
        window.addEventListener("focus", sync);
        document.addEventListener("visibilitychange", sync);
        return function () {
          alive = false;
          clearInterval(burst);
          clearTimeout(settle);
          window.removeEventListener("focus", sync);
          document.removeEventListener("visibilitychange", sync);
        };
      }, []);

      // The live resolution first, the captured prop second, the host's own
      // directory last — and that last one only once the session list has really
      // answered. Never the empty string: every request below rejects a missing
      // workspace, and an empty one would silently fall back on the host process
      // cwd — the bug this whole block exists to kill.
      var workspaceDir = workspace || liveWorkspace || (sessionListPending() ? "" : (hostWorkspace || ""));

      /**
       * Két munkaterület-útvonal összehasonlítható kulcsa.
       *
       * MIÉRT KELL: a panel eddig SZÖVEGESEN hasonlított (`toLowerCase`), viszont
       * a munkaterület ugyanaz a mappa lehet két alakban — ezen a gépen a
       * `C:\Szerver` és `C:\Herd` junction a `D:\Szerver`/`D:\Herd` alá mutat.
       * Mért eset (2026-11-14): a session fejléce `C:\Herd\termeszetgyogyaszoktatas-L12`
       * volt, a panelben visszatöltött futás viszont `D:\Herd\…` — a futás
       * ezért „másik projektnek" látszott, és a csempéje eltűnt, noha a dev
       * szerver FUTOTT (5173). A kulcs ezért a meghajtójelet és az elválasztót
       * normalizálja; a dokumentált kompromisszum: azonos farok + eltérő meghajtó
       * ezen a gépen ugyanazt a mappát jelenti.
       * @param {string} value
       * @returns {string}
       */
      function workspaceKey(value) {
        return String(value || "")
          .replace(/^[a-zA-Z]:/u, "")
          .replace(/[\\/]+/gu, "\\")
          .replace(/\\+$/u, "")
          .toLowerCase();
      }

      /**
       * A terminal's output height, when the user dragged it.
       *
       * The number is the height of the OUTPUT area in pixels, which is what the
       * drag handle under it changes. It is remembered per terminal and per
       * workspace (the layout document already carries search/zoom/active), so a
       * window that was made taller comes back the same size.
       */
      var heightPrefix = "height:";
      function readHeights(prefs) {
        var out = {};
        Object.keys(prefs || {}).forEach(function (key) {
          if (key.indexOf(heightPrefix) !== 0) return;
          var value = Number(prefs[key]);
          if (isFinite(value) && value >= 80) out[key.slice(heightPrefix.length)] = value;
        });
        return out;
      }
      var heightsState = react.useState(function () { return readHeights(prefs); });
      var heights = heightsState[0];
      var setHeights = heightsState[1];

      /**
       * The terminal's face and size, chosen by the reader.
       *
       * Both cycle through a short list of real terminal faces and a sane range of
       * sizes; the choice is remembered for the whole browser (it is about the
       * reader, not about one project), and it applies to the output AND to the
       * input line, which must line up with it.
       */
      var fontPrefsState = react.useState(readFontPrefs);
      var fontPrefs = fontPrefsState[0];
      var setFontPrefs = fontPrefsState[1];
      // The input line echoes what is typed, like a terminal, and masks itself
      // only at a secret prompt. "auto" is that rule; "show"/"hide" are the
      // reader's one-off overrides for the prompt currently on screen (see the
      // note at looksLikeSecretPrompt). Never persisted — see OLD_ECHO_PREF_KEY.
      var echoModeState = react.useState("auto");
      var echoMode = echoModeState[0];
      var setEchoMode = echoModeState[1];
      // The old preference inverted this, so it is dropped rather than read.
      react.useEffect(function () { forgetOldEchoPref(); }, []);
      var activeFont = FONT_OPTIONS[fontPrefs.font] || FONT_OPTIONS[0];
      var activeSize = SIZE_OPTIONS[fontPrefs.size] || 12;

      /**
       * The colour scheme the terminal paints for, kept live.
       *
       * The palette has to follow a theme switch without a reload (the corner
       * control and the OS setting both switch it), and the switch is visible in
       * exactly two places: `html.style.colorScheme` and the `data-ds-dark-theme`
       * attribute the theme presenter toggles on the body. Watching those two is
       * cheaper and more honest than polling a service, and it also covers a theme
       * that is switched by something this panel knows nothing about.
       */
      var schemeState = react.useState(currentColorScheme);
      var colorScheme = schemeState[0];
      var setColorScheme = schemeState[1];

      react.useEffect(function () {
        var read = function () {
          var next = currentColorScheme();
          setColorScheme(function (previous) { return previous === next ? previous : next; });
        };
        read();
        if (typeof MutationObserver !== "function") return undefined;
        var observer = new MutationObserver(read);
        try {
          observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
          if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme", "class", "style"] });
        } catch (error) { }
        return function () { try { observer.disconnect(); } catch (error) { } };
      }, []);

      /** This scheme's palette: the output window, its frame and its chrome. */
      var TERM = terminalPalette(colorScheme);

      function chooseFont(next) {
        var value = { font: next, size: fontPrefs.size };
        setFontPrefs(value);
        writeFontPrefs(value);
      }

      function chooseSize(next) {
        var value = { font: fontPrefs.font, size: next };
        setFontPrefs(value);
        writeFontPrefs(value);
      }

      // The previous press on a resize bar, for the double-click reset.
      var lastResizePress = react.useRef(null);

      /** Remember one terminal's dragged output height. */
      function setHeight(id, value) {
        setHeights(function (previous) {
          if (previous[id] === value) return previous;
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          next[id] = value;
          return next;
        });
      }

      /** Forget a dragged height: the next render is the panel's own default. */
      function clearHeight(id) {
        setHeights(function (previous) {
          if (previous[id] === undefined) return previous;
          var next = {};
          Object.keys(previous).forEach(function (key) { if (key !== id) next[key] = previous[key]; });
          return next;
        });
      }

      /**
       * Start dragging the output's bottom edge.
       *
       * Pointer capture is what makes the drag survive the cursor leaving the thin
       * bar, and the height is applied from the CURSOR position every move (start
       * height + the distance dragged), so it can never drift. The listeners live
       * on the handle element and are always removed again, including when the
       * pointer is cancelled by the window losing focus.
       *
       * The double click is detected HERE rather than with React's `onDoubleClick`:
       * `preventDefault()` on `pointerdown` (which stops the drag from selecting the
       * surrounding text) also suppresses the compatibility mouse events, so the
       * browser never synthesizes the `dblclick` React listens for. Measured — the
       * height simply refused to reset until this was done on the pointer stream.
       */
      function onResizeStart(event, id) {
        if (event.button !== undefined && event.button !== 0) return;
        var node = outputNodes.current[id];
        if (!node) return;
        var now = Date.now();
        var isSecondPress = lastResizePress.current !== null &&
          lastResizePress.current.id === id &&
          now - lastResizePress.current.at < 400;
        lastResizePress.current = isSecondPress ? null : { id: id, at: now };
        if (isSecondPress) {
          clearHeight(id);
          return;
        }
        event.preventDefault();
        var handle = event.currentTarget;
        var startY = event.clientY;
        var startHeight = node.getBoundingClientRect().height;
        var nextHeight = startHeight;

        function onMove(moveEvent) {
          var delta = moveEvent.clientY - startY;
          nextHeight = Math.max(80, Math.min(Math.round(window.innerHeight * 0.9), Math.round(startHeight + delta)));
          setHeight(id, nextHeight);
        }
        function stop() {
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", stop);
          handle.removeEventListener("pointercancel", stop);
          try { handle.releasePointerCapture(event.pointerId); } catch (error) { }
          reportToHost("terminal resize", id + " -> " + String(nextHeight) + "px");
        }

        try { handle.setPointerCapture(event.pointerId); } catch (error) { }
        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", stop);
        handle.addEventListener("pointercancel", stop);
      }

      // ---------------------------------------------------------- terminal intent
      //
      // The right Sidebar is PER SESSION: the framework mints one store per
      // session, and a session starts COLLAPSED with no tabs. A new workflow
      // therefore does not lose this terminal — the new session's column never had
      // it, and no registration can change that. What this panel CAN do is record
      // what the reader wants, which is what lets the watcher below put the tab
      // back:
      //   * the body mounting IS the reader opening the terminal, so that is when
      //     the intent becomes "yes" — per workspace, persisted, so a reload and an
      //     app restart keep it;
      //   * it is never cleared on unmount: switching to the files tab, collapsing
      //     the column and closing the tab all unmount this body, and the first two
      //     are not a decision. Guessing wrong in that direction is exactly what
      //     made the terminal disappear for good in the earlier build.
      // The re-open itself happens only on a SESSION SWITCH or at boot — never
      // while the reader works in the current session — so a closed tab still means
      // a terminal-free session until the next workflow starts.
      react.useEffect(function () {
        if (!docked || !workspaceDir) return undefined;
        rememberTerminalIntent(workspaceDir, true, rightbarExpanded());
        // The column can move between its rail and its panel while this body stays
        // mounted, so the rail half is re-read; only a change is written.
        var railTimer = setInterval(function () {
          var expanded = rightbarExpanded();
          if (expanded !== null) updateTerminalRail(workspaceDir, expanded === false);
        }, 2000);
        return function () {
          clearInterval(railTimer);
          // Nothing is written here on purpose (see above). The line is for
          // diagnosis only: it is the one record of WHEN the body left the screen.
          if (pageGoingAway) return;
          reportToHost("terminal panel", "unmounted in session " + String(sessionIdOf(props.sessions)));
        };
      }, [docked, workspaceDir]);

      // Record the right sidebar's width, but ONLY when the user actually drags
      // its resize handle. Passive observation was the earlier bug: the framework
      // resets the column to its 45% default when it re-renders, and the watcher
      // both mistook that for the user's width and wrote it back forever.
      react.useEffect(function () {
        if (!workspaceDir) return undefined;
        var dragStart = null;
        var startListeners = [];
        var endListeners = [];

        function onHandleDown(event) {
          var handle = event.target;
          if (!handle || handle.getAttribute("data-side") !== "rightbar") return;
          dragStart = event.clientX;
        }
        function onPointerUp(event) {
          // This plugin's own restore drag ends with a pointerup too; recording that
          // would save a width nobody chose.
          if (syntheticDrag) return;
          if (dragStart === null) return;
          dragStart = null;
          // Measured on the column the framework actually draws, not on the frame's
          // grid: the two disagree, and the drawn one is the width the user chose.
          var width = rightbarColumnWidth();
          if (width >= 240) {
            writeTerminalPrefs(workspaceDir, { rightbarWidth: width });
            reportToHost("terminal width", "remembered " + String(width));
          }
        }

        function bind() {
          var handles = document.querySelectorAll('[data-side="rightbar"]');
          for (var i = 0; i < handles.length; i++) {
            handles[i].addEventListener("pointerdown", onHandleDown, true);
            startListeners.push(handles[i]);
          }
          window.addEventListener("pointerup", onPointerUp, true);
          endListeners.push(window);
        }
        bind();
        // The handle mounts when the column is open; poll a little so a late
        // mount still gets its listener.
        var rebind = setInterval(bind, 2000);

        return function () {
          clearInterval(rebind);
          for (var i = 0; i < startListeners.length; i++) {
            startListeners[i].removeEventListener("pointerdown", onHandleDown, true);
          }
          for (var j = 0; j < endListeners.length; j++) {
            endListeners[j].removeEventListener("pointerup", onPointerUp, true);
          }
        };
      }, [workspaceDir]);

      // The layout lives on the host, so it has to be fetched once per workspace.
      // The state setters are used directly here: this is the one place that
      // fills the panel from storage, and it must not write back what it read.
      react.useEffect(function () {
        if (!workspaceDir) return undefined;
        var alive = true;
        fetch(LAYOUT_ROUTE + "?workspace=" + encodeURIComponent(workspaceDir), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!alive || !body || body.ok !== true || !body.layout) return;
            applyTerminalPrefs(workspaceDir, body.layout);
            if (typeof body.layout.active === "string") setActiveId(body.layout.active);
            if (typeof body.layout.zoom === "string") setZoomId(body.layout.zoom);
            if (typeof body.layout.search === "string") setSearch(body.layout.search);
            // The dragged output heights belong to the workspace layout too.
            setHeights(function (current) {
              var stored = readHeights(body.layout);
              // What the user dragged in THIS session wins over what was stored.
              return Object.assign({}, stored, current);
            });
          })
          .catch(function () { });
        return function () { alive = false; };
      }, [workspaceDir]);

      // Saving on every change would write while the user types; a short debounce
      // keeps the stored layout one step behind the last edit and nothing more.
      react.useEffect(function () {
        if (!workspaceDir) return undefined;
        var timer = setTimeout(function () {
          writeTerminalPrefs(workspaceDir, { search: search, zoom: zoomId, active: activeId });
        }, 600);
        return function () { clearTimeout(timer); };
      }, [workspaceDir, search, zoomId, activeId]);

      // A dragged output height is stored under its own key per terminal, so one
      // terminal being made taller cannot move another one.
      react.useEffect(function () {
        if (!workspaceDir) return undefined;
        var timer = setTimeout(function () {
          var patch = {};
          Object.keys(heights).forEach(function (id) {
            patch[heightPrefix + id] = heights[id];
          });
          if (Object.keys(patch).length > 0) writeTerminalPrefs(workspaceDir, patch);
        }, 500);
        return function () { clearTimeout(timer); };
      }, [workspaceDir, heights]);

      // Per-terminal input line, so a running command's question can be answered
      // without leaving the panel.
      var stdinState = react.useState({});
      var stdins = stdinState[0];
      var setStdins = stdinState[1];

      // The output filter appears only while it is being used.
      var searchOpenState = react.useState(typeof prefs.search === "string" && prefs.search !== "");
      var searchOpen = searchOpenState[0];
      var setSearchOpen = searchOpenState[1];

      function setStdin(id, value) {
        setStdins(function (previous) {
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          next[id] = value;
          return next;
        });
      }

      /** Send one line to a running command's standard input. */
      function sendStdin(id) {
        var value = (stdins[id] || "").trim();
        if (value === "") return;
        fetch("/ui-extras/cmd?action=stdin&id=" + encodeURIComponent(id) + "&data=" + encodeURIComponent(value),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setStdin(id, "");
              trackDirectory(id, value);
              // The next prompt starts from the terminal's own rule again: a peek
              // at one password must not reveal the next one, and a manual hide
              // must not outlive the line it was meant for.
              setEchoMode("auto");
            }
            refreshRuns();
          })
          .catch(function () { });
      }

      // The poll interval must not be re-created on every output chunk, so it
      // reads the current map through a ref instead of a dependency.
      var terminalsRef = react.useRef({});
      terminalsRef.current = terminals;

      // Current directory per terminal, mirrored into a ref for the same reason.
      var dirsRef = react.useRef({});

      // The panel's own box: whether it is actually on screen decides if the
      // automatic shell may start (a hidden tab must not spawn processes).
      var rootRef = react.useRef(null);

      // Ids the user closed. The host keeps a finished run for a short while so
      // its output can still be read, and the poll would therefore resurrect a
      // closed terminal; these ids are refused by the merge.
      var closedRef = react.useRef({});

      // Ha az aktív terminál eltűnik (leállt, bezárták, más bootból volt),
      // essünk vissza a legjobb élő futásra — üres terminál-felület helyett.
      react.useEffect(function () {
        if (activeId === null || activeId === undefined) return;
        if (terminals[activeId]) return;
        var fallback = pickBestTerminal(terminals, workspaceDir);
        if (fallback !== null) setActiveId(fallback);
      }, [terminals, activeId, workspaceDir]);

      // Current directory per terminal, tracked from the commands that change it
      // (the shell's own cwd is not visible from the host), starting at the
      // workspace root the session was opened in.
      var dirState = react.useState({});
      var dirs = dirState[0];
      var setDirs = dirState[1];
      dirsRef.current = dirs;

      function setDir(id, value) {
        setDirs(function (previous) {
          if (previous[id] === value) return previous;
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          next[id] = value;
          return next;
        });
      }

      /**
       * Follow `cd` in a command so the card can show where it currently runs.
       *
       * The shell resolves relative paths itself, so only an absolute target is
       * tracked; a relative one leaves the remembered directory in place instead
       * of showing something wrong.
       */
      function trackDirectory(id, command) {
        var match = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/u.exec(String(command || ""));
        if (!match) return;
        var target = match[1] || match[2] || match[3] || "";
        if (/^[A-Za-z]:[\\/]/u.test(target) || target.startsWith("\\\\") || target.startsWith("/")) {
          var cleaned = target.replace(/[\\/]+$/u, "");
          if (cleaned.length > 0) setDir(id, cleaned);
        }
      }

      /**
       * The workspace can arrive late: the session or the workspace list loads
       * after this panel mounts, and the panel must follow it, because a null
       * workspace disables every control and hides the start directory.
       */
      /** The label a quick command shows: the stored one, or the whole command. */
      function quickLabel(entry) {
        var label = String(entry.label || "");
        var command = String(entry.command || "");
        // Older saves kept only the first word, which showed "npm run build" as
        // "npm"; the full command is the honest label.
        if (label === "" || label === command.split(/\s+/u)[0]) return command;
        return label;
      }

      /** Open a terminal with no command: an interactive shell at the workspace root. */
      function newTerminal() {
        if (!workspaceDir) return;
        fetch("/ui-extras/cmd?action=run&workspace=" + encodeURIComponent(workspaceDir),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) return;
            setActiveId(body.id);
            setDir(body.id, workspaceDir);
            refreshRuns();
          })
          .catch(function () { });
      }

      function loadRunnables() {
        if (!workspaceDir) {
          setData({ status: "error", error: t("gitNoWorkspace") });
          return;
        }
        fetch("/ui-extras/cmd?action=list&workspace=" + encodeURIComponent(workspaceDir), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) { setData(body && body.ok === true ? { status: "ready", body: body } : { status: "error", error: (body && body.error) || "?" }); })
          .catch(function (error) { setData({ status: "error", error: String(error && error.message ? error.message : error) }); });
      }

      /**
       * Merge the host's run list into the local terminals.
       *
       * Only the missing tail of each output is appended, so polling every second
       * stays cheap even with a chatty command. A run the host has forgotten is
       * dropped, and one that finished keeps its last output with a done flag.
       */
      function refreshRuns() {
        return fetch("/ui-extras/cmd?action=runs", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true || !Array.isArray(body.runs)) return;
            setTerminals(function (previous) {
              var next = {};
              Object.keys(previous).forEach(function (id) { next[id] = previous[id]; });
              body.runs.forEach(function (run) {
                // A terminal the user closed stays closed: the host keeps the
                // finished record for a while, which would bring it back here.
                if (closedRef.current[run.id] === true) return;
                // A folyamatlistából felismert „külső" folyamat NEM terminál:
                // nincs olvasható kimenete és nem irányítható. Korábban üres
                // terminálként teleszemetelte a felületet (felhasználói jelzés,
                // 2026-11-14) — itt is kihagyjuk, a host már nem is küldi.
                if (run.external === true) return;
                // MINDEN ÉLŐ terminál látszik, függetlenül a kiválasztott
                // repótól (a felhasználó célja: „1 pane, de 4-5 munkafolyamat
                // fusson, és lehessen köztük váltani"). A MÁS munkaterületről
                // csak a HALOTT (befejezett) terminál marad ki — annak a
                // kimenete nem ebbe a panelbe tartozik, viszont egy futó
                // folyamatot látni kell, bármelyik repó van kiválasztva.
                if (workspaceKey(run.workspace) !== workspaceKey(workspaceDir) && run.alive !== true) return;
                var previousEntry = previous[run.id];
                var known = previousEntry ? previousEntry.received : 0;
                // The prompt prefix is stripped per line, but a chunk can arrive
                // in the middle of a line: the tail of the previous text is
                // re-processed so no half prompt survives.
                var chunk = run.length > known ? run.output.slice(known) : "";
                // Escape sequences and carriage returns are handled HERE, once per
                // chunk: the panel keeps finished LINES plus the unfinished tail,
                // which is what a terminal shows and what a `\r` rewrite needs.
                var raw = previousEntry ? chunk : run.output;
                var ingested = ingestTerminalText(stripAnsi(raw), previousEntry ? previousEntry.carry : "");
                var fresh = previousEntry ? ingested.lines : ingested.lines.slice(1);
                var kept = previousEntry ? previousEntry.lines.slice() : [];
                for (var li = 0; li < fresh.length; li++) {
                  var value = stripPrompts(fresh[li]);
                  if (kept.length > 0 && kept[kept.length - 1] === value) continue;
                  kept.push(value);
                }
                var keptLines = kept.length > 4000 ? kept.slice(-4000) : kept;
                next[run.id] = {
                  id: run.id,
                  workspace: run.workspace,
                  command: run.label || run.command,
                  startedAt: run.startedAt,
                  done: run.done === true,
                  code: run.code,
                  // Él-e a folyamat: ebből dől el, hogy a MÁS munkaterületről
                  // átvett terminál itt maradhat-e (fut) vagy kikerül (halott).
                  alive: run.alive === true,
                  lines: keptLines,
                  carry: ingested.carry,
                  received: run.length
                };
              });
              var present = {};
              body.runs.forEach(function (run) { present[run.id] = true; });
              Object.keys(next).forEach(function (id) {
                if (closedRef.current[id] === true) { delete next[id]; return; }
                // A más munkaterületről átvett terminál addig marad, amíg FUT;
                // ha leállt, kikerül (a kimenete nem ebbe a panelbe tartozik).
                if (workspaceKey(next[id].workspace) !== workspaceKey(workspaceDir) && next[id].alive !== true) { delete next[id]; return; }
                if (!present[id] && next[id].done === true) delete next[id];
              });
              return next;
            });
          })
          .catch(function () { });
      }

      // Both lists belong to ONE workspace: the quick commands are stored per
      // workspace root, and the runs of another project are not this panel's.
      // Keying them on the prop was the "opens with no saved commands" bug — the
      // docked tab's prop is null, so the one request that ever ran hit an empty
      // workspace, and only saving a command (which answered with a fresh list)
      // ever filled the row.
      react.useEffect(function () { loadRunnables(); }, [workspaceDir]);
      react.useEffect(function () { refreshRuns(); }, [workspaceDir]);

      /**
       * Follow the pane's Session into another project.
       *
       * A switch of workspace is a switch of project: finished terminals of the
       * previous one are noise (and their saved commands are not on screen any
       * more), while a RUNNING one is a server the user is deliberately watching,
       * so it is kept.
       */
      var termOwnerRef = react.useRef(null);
      react.useEffect(function () {
        if (!workspaceDir) return;
        var previous = termOwnerRef.current;
        termOwnerRef.current = workspaceDir;
        if (previous === null || previous === workspaceDir) return;
        closedRef.current = {};
        setTerminals(function (current) {
          var next = {};
          Object.keys(current).forEach(function (id) {
            if (current[id].done !== true) next[id] = current[id];
          });
          return next;
        });
        dirsRef.current = {};
        setDirs({});
        // NEM nullázunk: a felhasználó célja, hogy a futó munkafolyamatok
        // mindig elérhetők legyenek, és a váltás ne üres terminált mutasson.
        // Előbb a MÁR kiválasztott (ha még él), aztán az új munkaterülethez
        // tartozó legfrissebb élő, végül bármelyik legfrissebb élő futás.
        setActiveId(function (current) {
          var all = terminalsRef.current || {};
          if (current && all[current] && all[current].done !== true && all[current].alive !== false) return current;
          return pickBestTerminal(all, workspaceDir);
        });
        setZoomId(null);
        reportToHost("terminal workspace switch", String(previous) + " -> " + String(workspaceDir));
      }, [workspaceDir]);

      /**
       * A terminal panel is expected to BE a terminal: an empty panel with a
       * workspace known opens one interactive shell by itself, exactly like the
       * right-hand panel of any other editor. Only a DOCKED panel that is ON
       * SCREEN does this — the fallback overlay is opened deliberately and stays
       * quiet — and only once per mount, so closing the shell is not undone a
       * second later.
       *
       * The decision waits for the first run poll and then asks the HOST again:
       * two panels on the same workspace (two windows, or two tabs of one
       * session) would otherwise each start a shell for the same project. A
       * workspace that already has a run keeps it and starts nothing.
       */
      /**
       * A legjobb aktív terminál egy munkaterület-váltáshoz.
       *
       * Sorrend: (1) az új munkaterülethez tartozó ÉLŐ futás, a legfrissebb
       * indulás szerint; (2) ha ott nincs, bármely ÉLŐ futás (a felhasználó
       * célja: „minden futó munkafolyamat elérhető, bármelyik repó van
       * kiválasztva"); (3) null, ha semmi nem fut.
       *
       * @param all - a terminál-rekordok térképe (id -> rekord).
       * @param workspaceDir - a most kiválasztott munkaterület.
       * @returns {string|null} a kiválasztandó terminál id-ja.
       */
      function pickBestTerminal(all, workspaceDir) {
        var entries = Object.keys(all || {}).map(function (id) { return all[id]; });
        var alive = entries.filter(function (entry) {
          return entry && entry.done !== true && entry.alive !== false;
        });
        if (alive.length === 0) return null;
        var key = workspaceKey(workspaceDir);
        alive.sort(function (left, right) {
          return String(right.startedAt || "").localeCompare(String(left.startedAt || ""));
        });
        var own = alive.filter(function (entry) { return workspaceKey(entry.workspace) === key; });
        return (own.length > 0 ? own[0] : alive[0]).id;
      }
      var autoStartedRef = react.useRef(false);
      var panelTagRef = react.useRef(String(Math.floor(Math.random() * 1e9)));
      react.useEffect(function () {
        if (autoStartedRef.current || !docked || !workspaceDir) return undefined;
        if (!panelOnScreen(rootRef.current)) return undefined;
        if (Object.keys(terminalsRef.current).length > 0) {
          autoStartedRef.current = true;
          return undefined;
        }
        var alive = true;
        // Ask the host what is already running: the local map is empty on a fresh
        // mount, which says nothing about the project.
        fetch("/ui-extras/cmd?action=runs", { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!alive || autoStartedRef.current) return;
            var runs = body && body.ok === true && Array.isArray(body.runs) ? body.runs : [];
            var existing = runs.filter(function (run) {
              // ALIAS-TUDATOS összehasonlítás: a `C:\Herd\…` és a `D:\Herd\…`
              // ugyanaz a mappa ezen a gépen (junction). Szövegesen összevetve
              // „nincs futás" lett, és a panel ÜRES SHELLT indított minden
              // munkaterület-váltásnál — ez volt a „széteső panel".
              return workspaceKey(run.workspace) === workspaceKey(workspaceDir);
            });
            autoStartedRef.current = true;
            if (existing.length > 0) {
              reportToHost("terminal autostart skipped",
                workspaceDir + " (a projektben mar fut " + String(existing.length) + " terminal)");
              return;
            }
            // NEM indítunk üres terminált magától. A felhasználó kérése
            // (2026-11-14): „1 pane, de 4-5 munkafolyamat fusson, és lehessen
            // köztük váltani" — a váltás nem hozhat létre folyamatot. A „+"
            // gomb továbbra is nyit shellt.
            reportToHost("terminal autostart disabled",
              workspaceDir + " (nincs futás; üres terminált nem indítunk)");
          })
          .catch(function () { });
        return function () { alive = false; };
      }, [docked, workspaceDir, terminals]);

      // One poll loop for every terminal. It keeps running while any terminal is
      // alive, and the last tick after the final exit settles the exit code.
      react.useEffect(function () {
        var alive = true;
        var timer = setInterval(function () {
          if (!alive) return;
          var anyRunning = Object.keys(terminalsRef.current).some(function (id) {
            return terminalsRef.current[id].done !== true;
          });
          // A pending Ctrl+C is settled even when nothing is "running": that is
          // exactly the case it detects.
          var pending = Object.keys(interruptDeadlineRef.current);
          if (!anyRunning && pending.length === 0) return;
          refreshRuns();
          var now = Date.now();
          pending.forEach(function (id) {
            if (interruptDeadlineRef.current[id] <= now) settleInterrupt(id);
          });
        }, 1000);
        return function () { alive = false; clearInterval(timer); };
      }, [workspaceDir]);

      /** Start a command as a NEW terminal and focus it. */
      function runCommand(command) {
        if (!workspaceDir || !command) return;
        fetch("/ui-extras/cmd?action=run&workspace=" + encodeURIComponent(workspaceDir) + "&command=" + encodeURIComponent(command),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (!body || body.ok !== true) return;
            setActiveId(body.id);
            // The session starts in the workspace root, and a leading `cd`
            // changes that immediately.
            setDir(body.id, workspaceDir);
            trackDirectory(body.id, command);
            refreshRuns();
          })
          .catch(function () { });
      }

      /**
       * Stop this terminal's process TREE.
       *
       * The host kills the shell and everything it started (`taskkill /T` on
       * Windows): stopping only the shell left `npm run dev` running and holding
       * its port, which is the stuck process the ■ is supposed to end.
       */
      function killTerminal(id) {
        fetch("/ui-extras/cmd?action=kill&id=" + encodeURIComponent(id), { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok !== true) reportToHost("terminal kill failed", String(body.error));
            refreshRuns();
          })
          .catch(function () { });
      }

      // Ctrl+C handling: an interrupt is asked for first (`0x03`), and if the
      // process has produced nothing new shortly afterwards the tree is killed
      // outright. Measured: a piped powershell.exe ignores the console control
      // character for an in-process command, and a native program like `npm run
      // dev` does not read it either — so "send the key and hope" would look like
      // a broken panel.
      var interruptDeadlineRef = react.useRef({});
      var interruptFromRef = react.useRef({});
      var interruptingState = react.useState({});
      var interrupting = interruptingState[0];
      var setInterrupting = interruptingState[1];

      /** Send an interrupt request to one terminal's process. */
      function interruptTerminal(id) {
        var entry = terminalsRef.current[id];
        if (!entry || entry.done === true) return;
        interruptFromRef.current[id] = entry.received;
        setInterrupting(function (previous) {
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          next[id] = true;
          return next;
        });
        fetch("/ui-extras/cmd?action=stdin&id=" + encodeURIComponent(id) + "&data=" + encodeURIComponent("\u0003"),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              interruptDeadlineRef.current[id] = Date.now() + 1500;
              return;
            }
            reportToHost("terminal interrupt rejected", String(body && body.error));
            killTerminal(id);
          })
          .catch(function () { });
      }

      /** Send a control character (ESC, Ctrl+D, …) to one terminal's input. */
      function sendControl(id, text) {
        var entry = terminalsRef.current[id];
        if (!entry || entry.done === true) return;
        fetch("/ui-extras/cmd?action=stdin&id=" + encodeURIComponent(id) + "&data=" + encodeURIComponent(text),
          { headers: { Accept: "application/json" } })
          .then(function () { refreshRuns(); })
          .catch(function () { });
      }

      /**
       * The panel's own key handling for the input line.
       *
       * A text field alone cannot drive a terminal, which is why this exists:
       *   * Ctrl+C stops whatever is running (interrupt first, then the tree),
       *   * Escape sends the ESC byte PowerShell's line editor uses to clear the
       *     current line,
       *   * Ctrl+D sends the end-of-input byte,
       *   * a TEXT SELECTION keeps Ctrl+C as "copy" — the browser default.
       */
      function onTerminalKeyDown(event, id) {
        if ((event.ctrlKey || event.metaKey) && (event.key === "c" || event.key === "C")) {
          var input = event.currentTarget;
          var selection = typeof input.selectionStart === "number" && input.selectionStart !== input.selectionEnd;
          if (selection) return;
          event.preventDefault();
          interruptTerminal(id);
          return;
        }
        if (event.key === "Escape") {
          if (String(event.currentTarget.value || "") !== "") return;
          event.preventDefault();
          sendControl(id, "\u001b");
          return;
        }
        if ((event.ctrlKey || event.metaKey) && (event.key === "d" || event.key === "D")) {
          event.preventDefault();
          sendControl(id, "\u0004");
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          sendStdin(id);
        }
      }

      /**
       * Follow the tail of every terminal, like a terminal does.
       *
       * Keyed on the whole map so it runs after the text is in the DOM. A reader
       * who scrolled up is left where they are — but only until they scroll back
       * down or the panel remounts, because "shows the beginning" is the failure
       * this exists to prevent.
       */
      react.useEffect(function () {
        outputNodes.current = outputNodes.current || {};
        Object.keys(terminals).forEach(function (id) {
          var node = outputNodes.current[id];
          if (!node) return;
          try {
            if (followTail.current) node.scrollTop = node.scrollHeight;
          } catch (error) { }
        });
      }, [terminals]);

      // Scrolling up stops the follow, coming back to the bottom resumes it. The
      // `tailTick` state exists only to re-render the button when the follow
      // switches: the scroll position is not React state, so without a render the
      // button would keep claiming the tail is followed.
      var tailTickState = react.useState(0);
      var setTailTick = tailTickState[1];
      var tailFollowing = followTail.current === true;

      function onOutputScroll(id, event) {
        var node = event.currentTarget;
        try {
          var distance = node.scrollHeight - node.scrollTop - node.clientHeight;
          var following = distance < 60;
          if (following !== followTail.current) {
            followTail.current = following;
            setTailTick(function (value) { return value + 1; });
          }
        } catch (error) { }
      }

      // Coming back to the terminal panel resumes the tail: a reload must never
      // leave the panel parked at the top of a long log.
      react.useEffect(function () {
        followTail.current = true;
      }, [workspaceDir]);

      /**
       * Settle every pending interrupt: if the process stopped producing output
       * after the Ctrl+C, the interrupt worked; if it did not, the whole tree is
       * killed and the card says so, because silence would look like a hang.
       */
      function settleInterrupt(id) {
        var entry = terminalsRef.current[id];
        var from = interruptFromRef.current[id];
        delete interruptDeadlineRef.current[id];
        delete interruptFromRef.current[id];
        setInterrupting(function (previous) {
          if (previous[id] !== true) return previous;
          var next = {};
          Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
          delete next[id];
          return next;
        });
        if (!entry || entry.done === true || entry.received !== from) return;
        fetch("/ui-extras/cmd?action=kill&id=" + encodeURIComponent(id), { headers: { Accept: "application/json" } })
          .then(function () {
            setTerminals(function (previous) {
              var current = previous[id];
              if (!current) return previous;
              var next = {};
              Object.keys(previous).forEach(function (key) { next[key] = previous[key]; });
              next[id] = Object.assign({}, current, {
                lines: current.lines.concat([t("cmdInterruptForceKilled")])
              });
              return next;
            });
            refreshRuns();
          })
          .catch(function () { });
      }

      /**
       * Close a terminal for good.
       *
       * `forget` is what makes the close stick: killing alone leaves the finished
       * record on the host, which the next poll would show again. The id is also
       * remembered locally so nothing can resurrect it in the meantime.
       */
      function closeTerminal(id) {
        closedRef.current[id] = true;
        fetch("/ui-extras/cmd?action=forget&id=" + encodeURIComponent(id), { headers: { Accept: "application/json" } })
          .catch(function () { });
        setTerminals(function (previous) {
          var next = {};
          Object.keys(previous).forEach(function (key) { if (key !== id) next[key] = previous[key]; });
          return next;
        });
        if (activeId === id) setActiveId(null);
        if (zoomId === id) setZoomId(null);
        setDirs(function (previous) {
          var next = {};
          Object.keys(previous).forEach(function (key) { if (key !== id) next[key] = previous[key]; });
          return next;
        });
      }

      function addCustom() {
        var value = input.trim();
        if (!workspaceDir || value === "") return;
        // The label is the whole command: showing only its first word made
        // "npm run build" appear as "npm".
        fetch("/ui-extras/cmd?action=add&workspace=" + encodeURIComponent(workspaceDir) +
          "&name=" + encodeURIComponent(value) + "&label=" + encodeURIComponent(value) +
          "&command=" + encodeURIComponent(value),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) {
              setInput("");
              setData({ status: "ready", body: body });
            }
          })
          .catch(function () { });
      }

      /** Remove one saved quick command; npm scripts are not removable here. */
      function removeCustom(entry) {
        if (!workspaceDir || !entry) return;
        var name = String(entry.command || entry.id).replace(/^custom:/u, "");
        fetch("/ui-extras/cmd?action=remove&workspace=" + encodeURIComponent(workspaceDir) + "&name=" + encodeURIComponent(name),
          { headers: { Accept: "application/json" } })
          .then(function (response) { return response.json(); })
          .then(function (body) {
            if (body && body.ok === true) setData({ status: "ready", body: body });
          })
          .catch(function () { });
      }

      var body = data.status === "ready" ? data.body : null;
      var buttons = body ? (body.npm || []).concat(body.custom || []) : [];
      var order = Object.keys(terminals);
      var runningCount = order.filter(function (id) { return terminals[id].done !== true; }).length;

      /** A compact, square control: the meaning is on the tooltip. */
      function iconButton(enabled) {
        return {
          border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))",
          borderRadius: "7px",
          background: enabled ? "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))" : "transparent",
          color: "inherit",
          cursor: enabled ? "pointer" : "not-allowed",
          opacity: enabled ? 1 : 0.45,
          font: "inherit",
          lineHeight: 1,
          padding: "2px 8px"
        };
      }

      /** Drop every finished terminal for good, not just from this view. */
      function closeFinishedTerminals() {
        Object.keys(terminalsRef.current).forEach(function (id) {
          if (terminalsRef.current[id].done === true) closeTerminal(id);
        });
        setZoomId(null);
      }

      /**
       * One terminal card.
       *
       * Layout is deliberate and follows the complaints it has to answer:
       *   * the run state is the COLOURED DOT in the header; it needs no word,
       *     and "Fut…" next to the directory was noise in the wrong place;
       *   * the line count sits in the HEADER, right after the command;
       *   * the CURRENT DIRECTORY is the line between the header and the output,
       *     above it, so the output can never cover it;
       *   * the output is its own block and it FOLLOWS THE TAIL on every update:
       *     a terminal that shows the beginning of a long log is unusable.
       */
      function renderTerminal(id) {
        var entry = terminals[id];
        var isActive = id === activeId;
        var isZoomed = id === zoomId;
        // The kept LINES, plus the line the process is still writing (a prompt or
        // a progress line that has not been finished yet).
        var lines = entry.lines || [];
        var carried = String(entry.carry || "");
        var total = lines.length + (carried === "" ? 0 : 1);
        // Cap what is rendered: a build log can be huge and the browser only
        // needs the tail to be useful.
        var shown = lines.slice(-400);
        var hidden = total - shown.length;
        if (carried !== "") shown = shown.concat([carried]);
        var running = entry.done !== true;
        var dir = dirs[id] || workspaceDir;
        // The dot is the state: amber while it runs, green/red once it exited.
        var stateColor = entry.done === true ? (entry.code === 0 ? TERM.ok : TERM.fail) : TERM.accent;
        var stateTitle = entry.done === true
          ? t("cmdExited") + " " + (entry.code === null ? "?" : String(entry.code))
          : t("cmdRunning");
        // The output is user-sized: without a dragged height it keeps the
        // panel's own room, and once dragged that number is what it uses.
        var dragged = Number(heights[id]) > 0 ? Number(heights[id]) : null;
        var outputStyle = dragged === null
          ? {
            // A sensible DEFAULT, not a stage: 46vh per card meant two terminals
            // could not be seen together at all. This leaves room for two or three
            // cards plus their headers, and the drag handle (or the zoom button)
            // is there for anyone who wants a big one.
            minHeight: "170px",
            height: isZoomed ? "60vh" : (docked ? "22vh" : "240px"),
            maxHeight: isZoomed ? "70vh" : (docked ? "38vh" : "340px")
          }
          : {
            height: String(dragged) + "px",
            minHeight: "80px",
            maxHeight: isZoomed ? "80vh" : "70vh"
          };

        var output = (function () {
          if (search.trim() === "") return shown.join("\n");
          // A search term keeps only the matching lines: a build log is mostly
          // noise, and the panel is not a full text editor.
          var needle = search.trim().toLowerCase();
          var hits = shown.filter(function (line) { return line.toLowerCase().indexOf(needle) !== -1; });
          return hits.length > 0 ? hits.join("\n") : t("cmdNoMatch");
        })();
        // When the buffer is longer than what is drawn, the panel says so: a
        // silently truncated log reads as "the command stopped printing".
        if (search.trim() === "" && hidden > 0) {
          output = "⋯ " + t("cmdHiddenLines") + " " + String(hidden) + " " + t("cmdLines") + "\n" + output;
        }

        return jsx.jsxs("section", {
          "data-dsh-ui-extras": "terminal",
          style: {
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            maxWidth: "100%",
            // Without minHeight:0 a flex child refuses to shrink below its
            // content, which is how a long terminal used to grow past the pane.
            minHeight: 0,
            // The selected terminal is the one a new command belongs to. It only
            // needs a hint: the loud blue outline read as an alert for something
            // as ordinary as "this is the one the command line talks to".
            border: "1px solid " + (isActive ? TERM.borderActive : TERM.border),
            borderRadius: "9px",
            // The card is a console, not a panel surface: see TERM.card.
            background: TERM.card,
            color: TERM.text,
            overflow: "hidden"
          },
          children: [
            jsx.jsxs("header", {
              style: { display: "flex", gap: "6px", alignItems: "center", padding: "4px 6px", background: TERM.chrome },
              children: [
                jsx.jsxs("button", {
                  type: "button",
                  title: t("cmdSelectTerminal") + " · " + stateTitle,
                  onClick: function () { setActiveId(id); },
                  style: {
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    minWidth: 0,
                    flex: "1 1 auto",
                    border: 0,
                    background: "transparent",
                    color: "inherit",
                    font: "inherit",
                    cursor: "pointer",
                    textAlign: "left"
                  },
                  children: [
                    jsx.jsx("span", {
                      title: stateTitle,
                      style: { width: "8px", height: "8px", borderRadius: "50%", flex: "0 0 auto", background: stateColor }
                    }),
                    jsx.jsx("code", {
                      style: {
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        // A terminal is monospace; the command line is code.
                        fontFamily: activeFont.font,
                        fontSize: "12px"
                      },
                      children: entry.command
                    }),
                    // The line count belongs here, with the title it counts.
                    jsx.jsx("span", {
                      title: t("cmdLines"),
                      style: { flex: "0 0 auto", fontSize: "10.5px", opacity: 0.6 },
                      children: String(total)
                    })
                  ]
                }),
                running
                  ? jsx.jsx("button", {
                    type: "button",
                    title: t("cmdStopTree"),
                    "aria-label": t("cmdStopTree"),
                    onClick: function () { killTerminal(id); },
                    style: { border: 0, background: "transparent", color: TERM.danger, cursor: "pointer", font: "inherit" },
                    children: "■"
                  })
                  : null,
                // Appearance controls: the face and the size of THIS terminal's
                // text. Both cycle, both carry the current value in the tooltip —
                // a picker in a header this small would cost more than it gives.
                jsx.jsx("button", {
                  type: "button",
                  title: t("cmdFontFace") + ": " + activeFont.label,
                  "aria-label": t("cmdFontFace") + ": " + activeFont.label,
                  onClick: function () { chooseFont((fontPrefs.font + 1) % FONT_OPTIONS.length); },
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", fontFamily: activeFont.font, fontSize: "11px", lineHeight: 1, padding: "0 3px" },
                  children: "Aa"
                }),
                jsx.jsx("button", {
                  type: "button",
                  title: t("cmdFontSize") + ": " + String(activeSize) + "px",
                  "aria-label": t("cmdFontSize") + ": " + String(activeSize) + "px",
                  onClick: function () { chooseSize((fontPrefs.size + 1) % SIZE_OPTIONS.length); },
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", fontFamily: activeFont.font, fontSize: "11px", lineHeight: 1, padding: "0 3px" },
                  children: "A±"
                }),
                jsx.jsx("button", {
                  type: "button",
                  title: t("cmdFollowTailHint"),
                  "aria-label": t("cmdFollowTail"),
                  onClick: function () {
                    followTail.current = true;
                    var node = outputNodes.current[id];
                    try { if (node) node.scrollTop = node.scrollHeight; } catch (error) { }
                    setTailTick(function (value) { return value + 1; });
                  },
                  style: {
                    border: "1px solid " + (tailFollowing ? "var(--dsw-alias-border-l2, rgba(255,255,255,0.18))" : "var(--dsw-alias-border-l4, rgba(255,255,255,0.4))"),
                    borderRadius: "6px",
                    background: tailFollowing ? "transparent" : "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))",
                    color: "inherit",
                    cursor: "pointer",
                    font: "inherit",
                    lineHeight: 1,
                    padding: "1px 6px",
                    opacity: tailFollowing ? 0.65 : 1
                  },
                  children: "⤓"
                }),
                jsx.jsx("button", {
                  type: "button",
                  title: isZoomed ? t("cmdZoomOut") : t("cmdZoomIn"),
                  "aria-label": isZoomed ? t("cmdZoomOut") : t("cmdZoomIn"),
                  onClick: function () { setZoomId(isZoomed ? null : id); },
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                  children: isZoomed ? "⤡" : "⤢"
                }),
                jsx.jsx("button", {
                  type: "button",
                  title: t("cmdCloseTerminal"),
                  "aria-label": t("cmdCloseTerminal"),
                  onClick: function () { closeTerminal(id); },
                  style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                  children: "✕"
                })
              ]
            }),
            // Current directory: its own line between the header and the output.
            // Nothing else rides here — the state is the dot and the count is in
            // the header — so the directory can use the whole width.
            jsx.jsx("div", {
              "data-dsh-ui-extras": "terminal-dir",
              title: t("cmdDirectoryHint") + " " + (dir || t("gitNoWorkspace")),
              style: {
                display: "flex",
                gap: "8px",
                alignItems: "center",
                padding: "2px 8px",
                fontSize: "11px",
                opacity: 0.85,
                background: TERM.card,
                borderBottom: "1px solid " + TERM.border
              },
              children: [
                jsx.jsx("span", {
                  style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 auto", minWidth: 0 },
                  children: "📁 " + (dir || "?")
                }),
                // Only a transient state may appear here: it is not a statistic.
                interrupting[id] === true
                  ? jsx.jsx("span", { style: { flex: "0 0 auto", color: TERM.accent }, children: t("cmdInterrupting") })
                  : null
              ]
            }),
            jsx.jsx("pre", {
              "data-dsh-ui-extras": "cmd-output",
              ref: function (node) {
                outputNodes.current[id] = node;
                // The first paint of a long log must land on the tail too: the
                // effect above runs after this ref, but a node that was just
                // created has never been scrolled.
                if (!node) return;
                try {
                  if (followTail.current) node.scrollTop = node.scrollHeight;
                } catch (error) { }
              },
              onScroll: function (event) { onOutputScroll(id, event); },
              style: Object.assign({
                margin: 0,
                padding: "6px 8px",
                flex: "1 1 auto",
                overflow: "auto",
                // The terminal's own paper: darker than the card around it.
                background: TERM.surface,
                color: TERM.text,
                // The chosen face and size, from the panel's own toolbar.
                fontFamily: activeFont.font,
                fontSize: String(activeSize) + "px",
                lineHeight: "16px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word"
              }, outputStyle),
              children: output
            }),
            // The output is a terminal WINDOW: the bar under it changes its height
            // with the mouse, and a double click puts the panel's own height back.
            jsx.jsx("div", {
              "data-dsh-ui-extras": "cmd-resize",
              title: t("cmdResizeHint"),
              onPointerDown: function (event) { onResizeStart(event, id); },
              style: {
                height: "7px",
                flex: "0 0 auto",
                cursor: "ns-resize",
                background: TERM.chrome,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                touchAction: "none"
              },
              children: jsx.jsx("span", {
                style: { width: "24px", height: "2px", borderRadius: "2px", background: TERM.handle }
              })
            }),
            // A running command can wait for an answer; shortcuts work here, so a
            // stuck process can be stopped without reaching for the mouse. A
            // finished one has no input left to take.
            running
              ? (function () {
                // The cursor stands on the LAST line of the output, so that is the
                // only line that can be a prompt. Checking a whole screenful is how
                // an old "token"/"secret" mention used to mask ordinary typing for
                // the rest of the session.
                var promptLine = carried !== ""
                  ? carried
                  : (lines.length > 0 ? lines[lines.length - 1] : "");
                var secretPrompt = looksLikeSecretPrompt(promptLine);
                // The terminal's rule, with the reader's one-off override on top:
                // echo by default, mask at a secret, and let the 🙈/👁 button flip
                // exactly the prompt that is on screen.
                var hideTyped = echoMode === "hide" ? true : (echoMode === "show" ? false : secretPrompt);
                return jsx.jsxs("div", {
                  // Comfortable input row: the field needs air above and below the
                  // text, and the controls line up with its height instead of
                  // cramping it ("flat" was the complaint and it is a padding bug).
                  style: { display: "flex", gap: "4px", alignItems: "center", padding: "5px 6px", background: TERM.chrome },
                  children: [
                    jsx.jsx("input", {
                      // `text` while the reader types an ordinary command, exactly
                      // like a terminal's echo; `password` the moment the output asks
                      // for a secret, so a sudo/ssh/git password never ends up in a
                      // tooltip, a screenshot or a recording.
                      type: hideTyped ? "password" : "text",
                      autoComplete: "off",
                      value: stdins[id] || "",
                      placeholder: hideTyped ? t("cmdSecretPlaceholder") : t("cmdStdinPlaceholder"),
                      title: hideTyped ? t("cmdSecretHint") : t("cmdStdinHint"),
                      spellCheck: false,
                      onKeyDown: function (event) { onTerminalKeyDown(event, id); },
                      onChange: function (event) { setStdin(id, event.currentTarget.value); },
                      style: {
                        flex: "1 1 auto",
                        minWidth: 0,
                        padding: "5px 8px",
                        lineHeight: "18px",
                        borderRadius: "6px",
                        background: TERM.surface,
                        color: TERM.text,
                        border: "1px solid " + (hideTyped ? "var(--dsw-alias-state-warn-secondary, rgba(251,191,36,0.55))" : TERM.border),
                        fontFamily: activeFont.font,
                        fontSize: String(activeSize) + "px"
                      }
                    }),
                    // Icon controls everywhere: the panel is narrow, and a word
                    // costs three times the width of the glyph it explains.
                    jsx.jsx("button", {
                      type: "button",
                      title: hideTyped ? t("cmdEchoShowHint") : t("cmdEchoHideHint"),
                      "aria-label": hideTyped ? t("cmdEchoShow") : t("cmdEchoHide"),
                      "data-dsh-ui-extras": "cmd-echo",
                      "data-dsh-ui-extras-hidden": hideTyped ? "1" : "0",
                      onClick: function () {
                        // One click flips the CURRENT prompt; the next one starts
                        // from the terminal's own rule again (see sendStdin).
                        setEchoMode(hideTyped ? "show" : "hide");
                      },
                      style: { border: 0, background: "transparent", color: hideTyped ? TERM.accent : "inherit", cursor: "pointer", font: "inherit", lineHeight: 1, padding: "0 3px" },
                      children: hideTyped ? "🙈" : "👁"
                    }),
                    jsx.jsx("button", {
                      type: "button",
                      disabled: (stdins[id] || "").trim() === "",
                      title: t("cmdStdinSendHint"),
                      "aria-label": t("cmdStdinSend"),
                      onClick: function () { sendStdin(id); },
                      style: iconButton((stdins[id] || "").trim() !== ""),
                      children: "➤"
                    }),
                    jsx.jsx("button", {
                      type: "button",
                      title: t("cmdInterrupt"),
                      "aria-label": t("cmdInterruptShort"),
                      onClick: function () { interruptTerminal(id); },
                      style: { border: "1px solid " + (colorScheme === "light" ? "rgba(185,28,28,0.35)" : "rgba(252,165,165,0.4)"), borderRadius: "7px", background: "transparent", color: TERM.danger, cursor: "pointer", font: "inherit", lineHeight: 1, padding: "4px 8px" },
                      children: "^C"
                    })
                  ]
                });
              })()
              : null
          ]
        }, id);
      }

      return jsx.jsxs("div", {
        "data-dsh-ui-extras": "cmd-panel",
        ref: rootRef,
        style: {
          // Docked tab body: fill the pane the right sidebar gives it. The
          // fallback overlay is deliberately SMALL and anchored to the corner: a
          // full-width fallback covered the conversation, which is worse than not
          // showing the panel at all.
          position: docked ? "relative" : "fixed",
          bottom: docked ? undefined : "16px",
          right: docked ? undefined : "16px",
          top: docked ? undefined : "auto",
          zIndex: docked ? undefined : 40,
          width: docked ? "100%" : "min(460px, 92vw)",
          height: docked ? "100%" : "min(360px, 60vh)",
          maxHeight: docked ? "none" : "60vh",
          // A docked pane is a narrow column: nothing inside may push the panel
          // wider than it or past its bottom edge, or it paints over the
          // conversation next to it.
          maxWidth: "100%",
          minWidth: 0,
          minHeight: 0,
          overflowX: "hidden",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          padding: docked ? "8px 10px" : "10px 12px",
          border: docked ? 0 : "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))",
          borderRadius: docked ? 0 : "10px",
          background: docked ? "transparent" : "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.98))",
          color: "var(--dsw-alias-label-primary, #e8eaed)",
          boxShadow: docked ? undefined : "0 10px 30px rgba(0,0,0,0.45)",
          boxSizing: "border-box",
          fontSize: "12px",
          lineHeight: "18px",
          textAlign: "left"
        },
        children: [
          jsx.jsxs("div", {
            style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" },
            children: [
              jsx.jsxs("strong", {
                children: [
                  t("cmdTitle"),
                  order.length > 0
                    ? jsx.jsxs("span", { style: { fontWeight: 400, opacity: 0.7 }, children: [
                      " · " + String(order.length) + " " + t("cmdTerminals"),
                      runningCount > 0 ? " (" + String(runningCount) + " " + t("cmdRunningShort") + ")" : ""
                    ] })
                    : null
                ]
              }),
              jsx.jsxs("span", { style: { display: "inline-flex", gap: "4px", alignItems: "center" }, children: [
                // The filter is an icon until it is used: a permanent text field
                // would cost width in an already narrow pane.
                searchOpen
                  ? jsx.jsx("input", {
                    type: "text",
                    autoFocus: true,
                    value: search,
                    placeholder: t("cmdSearchPlaceholder"),
                    title: t("cmdSearchHint"),
                    onChange: function (event) { setSearch(event.currentTarget.value); },
                    onKeyDown: function (event) {
                      if (event.key === "Escape") { setSearch(""); setSearchOpen(false); }
                    },
                    style: { width: "130px", padding: "1px 6px", borderRadius: "6px", background: "transparent", color: "inherit", border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))", font: "inherit" }
                  })
                  : jsx.jsx("button", {
                    type: "button",
                    title: t("cmdSearchHint"),
                    "aria-label": t("cmdSearchHint"),
                    onClick: function () { setSearchOpen(true); },
                    style: iconButton(true),
                    children: "🔍"
                  }),
                // A docked tab is closed by its own chip, so only the fallback
                // overlay carries a close button.
                docked
                  ? null
                  : jsx.jsx("button", {
                    type: "button",
                    onClick: props.onClose,
                    style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" },
                    children: "✕"
                  })
              ] })
            ]
          }),
          // Where the commands of THIS view will run. Showing it here removes the
          // guesswork that produced "npm run dev" in the wrong project: the panel
          // is narrow, so the path is one ellipsised line with the full path on
          // the tooltip.
          jsx.jsx("div", {
            "data-dsh-ui-extras": "cmd-workspace",
            title: workspaceDir || t("cmdRunsInUnknown"),
            style: {
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              opacity: workspaceDir ? 0.75 : 0.55,
              fontSize: "11px"
            },
            children: workspaceDir
              ? "📁 " + t("cmdRunsIn") + " " + workspaceDir
              : "📁 " + t("cmdRunsInUnknown")
          }),
          // ------------------------------------------------- quick commands
          // A saved command starts a NEW terminal with one click, so a routine
          // command never has to be typed again. Custom entries carry a remove
          // button; npm scripts come from package.json and are not removable here.
          jsx.jsxs("div", {
            style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" },
            children: buttons.length > 0
              ? buttons.map(function (entry) {
                var custom = entry.source === "custom";
                return jsx.jsxs("span", {
                  style: { display: "inline-flex", alignItems: "center" },
                  children: [
                    jsx.jsx("button", {
                      type: "button",
                      key: entry.id,
                      title: t("cmdQuickRun") + ": " + entry.command,
                      onClick: function () { runCommand(entry.command); },
                      style: {
                        border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))",
                        borderRadius: custom ? "7px 0 0 7px" : "7px",
                        background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(255,255,255,0.08))",
                        color: "inherit",
                        cursor: "pointer",
                        font: "inherit",
                        padding: "2px 10px"
                      },
                      children: quickLabel(entry)
                    }),
                    custom
                      ? jsx.jsx("button", {
                        type: "button",
                        title: t("cmdQuickRemove"),
                        onClick: function () { removeCustom(entry); },
                        style: {
                          border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))",
                          borderLeft: 0,
                          borderRadius: "0 7px 7px 0",
                          background: "var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.04))",
                          color: "inherit",
                          cursor: "pointer",
                          font: "inherit",
                          padding: "2px 6px"
                        },
                        children: "✕"
                      })
                      : null
                  ]
                }, entry.id);
              })
              : jsx.jsx("span", { title: t("cmdQuickHint"), style: { opacity: 0.7 }, children: t("cmdNoRunnables") })
          }),
          jsx.jsxs("div", {
            style: { display: "flex", gap: "4px", alignItems: "center" },
            children: [
              // Multi-line commands are normal (a pipeline, a small script), so
              // this is a textarea: Enter runs the command, Shift+Enter opens a
              // new line, Ctrl+Enter saves the whole block as a quick command.
              jsx.jsx("textarea", {
                value: input,
                rows: input.indexOf("\n") >= 0 ? Math.min(6, input.split("\n").length) : 1,
                placeholder: t("cmdPlaceholder"),
                title: t("cmdPlaceholderHint"),
                spellCheck: false,
                onChange: function (event) { setInput(event.currentTarget.value); },
                onKeyDown: function (event) {
                  if (event.key !== "Enter") return;
                  if (event.ctrlKey || event.metaKey) {
                    event.preventDefault();
                    addCustom();
                    return;
                  }
                  if (event.shiftKey) return;
                  event.preventDefault();
                  runCommand(input.trim());
                },
                style: {
                  flex: "1 1 auto",
                  minWidth: 0,
                  resize: "vertical",
                  padding: "2px 6px",
                  borderRadius: "6px",
                  background: "transparent",
                  color: "inherit",
                  border: "1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))",
                  fontFamily: "Consolas, 'Cascadia Mono', monospace",
                  fontSize: "11.5px",
                  lineHeight: "16px"
                }
              }),
              // Icon-only controls: the panel is narrow, so the meaning rides the
              // tooltip instead of taking horizontal space.
              jsx.jsx("button", {
                type: "button",
                title: t("cmdNewTerminalHint"),
                "aria-label": t("cmdNewTerminalHint"),
                disabled: !workspaceDir,
                onClick: newTerminal,
                style: iconButton(Boolean(workspaceDir)),
                children: "＋"
              }),
              jsx.jsx("button", {
                type: "button",
                disabled: input.trim() === "",
                title: t("cmdRunHint"),
                "aria-label": t("cmdRunHint"),
                onClick: function () { runCommand(input.trim()); },
                style: iconButton(input.trim() !== ""),
                children: "▶"
              }),
              jsx.jsx("button", {
                type: "button",
                disabled: input.trim() === "",
                title: t("cmdSaveHint"),
                "aria-label": t("cmdSaveHint"),
                onClick: addCustom,
                style: iconButton(input.trim() !== ""),
                children: "💾"
              }),
              jsx.jsx("button", {
                type: "button",
                title: t("cmdRunsHint"),
                "aria-label": t("cmdRunsHint"),
                onClick: refreshRuns,
                style: iconButton(true),
                children: "⟳"
              }),
              jsx.jsx("button", {
                type: "button",
                title: t("cmdClearHint"),
                "aria-label": t("cmdClearHint"),
                onClick: function () { closeFinishedTerminals(); },
                style: iconButton(order.some(function (id) { return terminals[id].done === true; })),
                children: "🧹"
              })
            ]
          }),
          order.length === 0
            ? jsx.jsx("div", { style: { opacity: 0.7 }, children: t("cmdNoTerminals") })
            : jsx.jsx("div", {
              "data-dsh-ui-extras": "terminals",
              style: {
                display: "grid",
                // A docked pane is narrow, so its terminals stack; the wide
                // fallback overlay lays them out side by side.
                gridTemplateColumns: zoomId !== null || docked
                  ? "1fr"
                  : "repeat(auto-fit, minmax(320px, 1fr))",
                // The grid may not be wider than the pane, and its rows may not
                // squeeze the cards into each other.
                maxWidth: "100%",
                minWidth: 0,
                gap: "8px"
              },
              children: (zoomId !== null && terminals[zoomId] ? [zoomId] : order).map(renderTerminal)
            })
        ]
      });
    });

    /**
     * The selected workspace path from the `workspaces` service, or null.
     *
     * Used where only the path is needed (the auto-reopen key), separately from
     * the full three-source resolution a panel performs.
     */
    function selectedWorkspaceOf(workspaces) {
      try {
        if (!workspaces || typeof workspaces.getSnapshot !== "function") return null;
        var state = workspaces.getSnapshot();
        var list = state && Array.isArray(state.list) ? state.list : [];
        var picked = state && state.selected !== undefined && state.selected !== null
          ? state.selected
          : (state ? state.selectedId : undefined);
        var chosen = list.filter(function (item) {
          return item && (item.id === picked || item.path === picked);
        })[0];
        if (chosen && chosen.path) return chosen.path;
        if (list.length > 0 && list[0] && list[0].path) return list[0].path;
      } catch (error) { }
      return null;
    }

    /**
     * Workspace root of the active context, through the official client paths.
     *
     * Three sources, in order, because a panel may be mounted with no session at
     * all (the right sidebar's tab body receives none):
     *   1. the session's `cwd` (`ctx.sessions.list.byId[sessionId].cwd`),
     *   2. the SELECTED workspace of `ctx.workspaces`, which is what the sidebar
     *      highlights and the only source that exists before a session is picked,
     *   3. the first workspace in that list.
     *
     * `fallback` is the host's own answer (`/ui-extras/workspace`), used when the
     * client knows no workspace at all, so a panel is never left without a
     * directory to run commands in.
     */
    function resolveWorkspace(sessions, sessionId, workspaces, fallback) {
      try {
        if (sessions && sessions.list) {
          var snapshot = sessions.list.getSnapshot();
          var id = sessionId;
          if (id === undefined || id === null) {
            var selected = snapshot && snapshot.selected;
            id = typeof selected === "string" ? selected : (selected && selected.id);
          }
          if ((id === undefined || id === null) && snapshot) id = snapshot.current;
          if (id !== undefined && id !== null) {
            var entry = snapshot && snapshot.byId ? snapshot.byId[id] : undefined;
            if (entry && entry.cwd) return entry.cwd;
          }
        }
      } catch (error) { }

      try {
        if (workspaces && typeof workspaces.getSnapshot === "function") {
          var state = workspaces.getSnapshot();
          var list = state && Array.isArray(state.list) ? state.list : [];
          var picked = state && state.selected !== undefined && state.selected !== null
            ? state.selected
            : (state ? state.selectedId : undefined);
          var chosen = list.filter(function (item) {
            return item && (item.id === picked || item.path === picked);
          })[0];
          if (chosen && chosen.path) return chosen.path;
          if (list.length > 0 && list[0] && list[0].path) return list[0].path;
        }
      } catch (error) { }

      return typeof fallback === "string" && fallback.length > 0 ? fallback : null;
    }

    /**
     * Contains a panel's failure.
     *
     * A panel and the corner buttons live in the same React tree, so one throwing
     * panel used to unmount the whole thing — the button row vanished with it,
     * which is exactly what a ReferenceError inside the git panel did. This
     * boundary keeps the failure inside the panel's own box and shows the reason
     * instead.
     */
    class PanelBoundary extends react.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error: error };
      }

      componentDidCatch(error, info) {
        reportToHost("panel crashed", this.props.name + " :: " +
          String(error && error.stack ? error.stack : error) + " :: " + String(info && info.componentStack ? info.componentStack : ""));
      }

      render() {
        if (this.state.error !== null) {
          return jsx.jsxs("div", {
            "data-dsh-ui-extras": "panel-error",
            // Melyik panel doboza ez: a "kívülre kattintás bezár" logika
            // ebből tudja, hogy a hibadoboz a saját panelé (lásd GIT_PANEL_MARK).
            "data-dsh-ui-extras-owner": this.props.owner,
            style: {
              position: "fixed",
              top: "56px",
              right: "12px",
              zIndex: 700,
              maxHeight: "calc(100vh - 220px)",
              width: "min(520px, 92vw)",
              padding: "10px 12px",
              border: "1px solid rgba(252,165,165,0.5)",
              borderRadius: "10px",
              background: "var(--dsw-alias-bg-layer-2, rgba(21,21,23,0.98))",
              color: "#fca5a5",
              fontSize: "12px",
              lineHeight: "18px",
              textAlign: "left"
            },
            children: [
              jsx.jsx("div", { children: this.props.name + " — " + (this.props.label || "hiba") }),
              jsx.jsx("div", { style: { opacity: 0.85, whiteSpace: "pre-wrap", marginTop: "4px" }, children: String(this.state.error && this.state.error.message ? this.state.error.message : this.state.error) }),
              jsx.jsx("button", {
                type: "button",
                onClick: this.props.onClose,
                style: { marginTop: "6px", border: "1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.25))", borderRadius: "7px", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", padding: "2px 10px" },
                children: "Bezárás"
              })
            ]
          });
        }
        return this.props.children;
      }
    }

    /**
     * Terminal tab identity in the right sidebar's tab system.
     *
     * `id` is what the body and title register under; `kind` is what `openTab`
     * names. The tab is a DOC PAGE rather than an overlay, so terminals live in
     * the same column as the files panel: they can be split, made fullscreen and
     * remembered by the layout instead of floating over the conversation.
     */
    var TERMINAL_KIND = "ui-extras-terminal";
    var TERMINAL_ID = "dsh-ui-extras/terminal";

    /** The terminal tab's registry definition; copy is read fresh per call. */
    function terminalDefinition(t) {
      return {
        id: TERMINAL_ID,
        kind: TERMINAL_KIND,
        // `extension` (the default) is the band that may take over a builtin
        // kind, and it outranks every shipped viewer for the same address.
        priority: "extension",
        title: function () { return t("cmdTitle"); },
        guide: [{
          order: 40,
          title: function () { return t("cmdTitle"); },
          description: function () { return t("cmdGuideDescription"); }
        }]
      };
    }

    /**
     * Connection watchdog.
     *
     * A tray-side auto-heal, the restart button or a deploy can restart the
     * Harness server, but an already open page only holds the previous
     * WebSocket: it stays on "Reconnecting…" forever even though the server is
     * back. This watchdog pings a lightweight host route every 5 seconds.
     *
     * Two details make it actually recover:
     *   * the ping has a deadline, because a request issued while the server is
     *     dying never settles and would silently stop the whole watchdog;
     *   * the reload goes through the same fresh-token navigation the buttons
     *     use, because a restarted server mints a NEW token — reloading the old
     *     address answers 401 and the page would stay dead.
     */
    function startConnectionWatchdog() {
      var failures = 0;
      var recovering = false;
      var timeout = 6000;
      /** When this beat last ran, to expose a blocked main thread. */
      var lastBeat = Date.now();
      /** A szerver IDENTITÁSA (pid) az első pingnél: ehhez hasonlítunk. */
      var baselinePid = null;

      function request(url) {
        // The component publishes its abortable fetch; before the first render
        // there is nothing to borrow, and a plain fetch is enough for a ping.
        if (serverRecovery && serverRecovery.fetchWithTimeout) {
          return serverRecovery.fetchWithTimeout(url, { cache: "no-store" }, timeout);
        }
        return fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
      }

      function ping() {
        // A frozen interface leaves NO other trace: no exception, no failed
        // request, and the framework's own timers simply stop. This 5-second
        // beat is the only clock that would notice, so a gap longer than two
        // beats is reported the moment the thread runs again — which turns
        // "the UI froze" into a timestamp and a duration in this log.
        var now = Date.now();
        var gap = now - lastBeat;
        lastBeat = now;
        if (gap > 12000) {
          reportToHost("main thread stalled", String(Math.round(gap / 1000)) + "s without a beat (frozen from " +
            new Date(now - gap).toISOString() + " to " + new Date(now).toISOString() + ")");
        }
        if (recovering) return;
        // MÉRT HIBA (2026-11-16): a beat korábban a `/ui-extras/balance`
        // végpontot hívta, ami KÜLSŐ API-t kérdez (egyenleg). Egy átmeneti hiba
        // vagy rate limit után az első SIKERES válaszra a kód azt hitte, hogy
        // „kicserélték a szervert", és ÚJRATÖLTÖTTE a panelt — a felhasználó ezt
        // úgy látta, hogy eltűnik egy munkaterület munkafolyamat-listája, majd a
        // panel újraindul. Ezért a beat HELYI, olcsó végpontot hív, és
        // újratöltés CSAK akkor történik, ha a szerver PROCESSZE (pid) tényleg
        // megváltozott.
        request("/ui-extras/harness-url")
          .then(function (response) {
            return response.ok
              ? response.json().catch(function () { return {}; })
              : Promise.reject(new Error("HTTP " + response.status));
          })
          .then(function (body) {
            var pid = body && body.pid !== undefined && body.pid !== null ? String(body.pid) : null;
            if (baselinePid === null) baselinePid = pid;
            if (failures === 0) return;
            var wasDown = failures;
            failures = 0;
            if (pid === null || baselinePid === null || pid === baselinePid) {
              // Ugyanaz a szerverprocessz válaszol: nincs mit újratölteni.
              console.info("[dsh-ui-extras] recovered on the same server (" + wasDown + " failed beats); no reload");
              return;
            }
            recovering = true;
            console.info("[dsh-ui-extras] the server process changed; reconnecting");
            navigateToFreshServer(6);
          })
          .catch(function () {
            failures++;
            if (failures === 4) {
              console.warn("[dsh-ui-extras] the host stopped answering; waiting for the server to come back");
            }
          });
      }

      /** Reload onto the freshest sign-in URL, retrying while the new server boots. */
      function navigateToFreshServer(attempts) {
        if (serverRecovery && serverRecovery.reloadWhenServerIsBack) {
          serverRecovery.reloadWhenServerIsBack(attempts, 2000);
          return;
        }
        window.location.reload();
      }

      // A restart takes tens of seconds; a 5-second beat notices the server
      // coming back quickly, which keeps the "Reconnecting" window short.
      var timer = setInterval(ping, 5000);
      return function () { clearInterval(timer); };
    }

    /**
     * „Háttérmunkák" nézet a Beszélgetés/Pálya fülsávban.
     *
     * MIÉRT: a háttérfolyamatok listája eddig csak a felső sor jelzőjében
     * (core `job-list`) volt elérhető, ami helyet foglalt és mindig ott volt.
     * A `conversation.view` slot hivatalos bővítési pont: egy új `id`-vel a
     * meglévők MELLÉ kerül (`replaceRisk: none`), a felső sor jelzőjét pedig
     * ugyanazzal az id-vel (`job-list`) felülírjuk — így az eltűnik onnan.
     *
     * Az adat ugyanaz, amit a terminál-panel használ:
     * `GET /ui-extras/cmd?action=runs` → { ok, runs: [{ id, label, workspace,
     * startedAt, alive, external, output, length }] }.
     */
    function JobsView(props) {
      var t = props && typeof props.t === "function" ? props.t : function (key) { return key; };
      var stateRuns = react.useState([]);
      var runs = stateRuns[0];
      var setRuns = stateRuns[1];
      var stateError = react.useState("");
      var error = stateError[0];
      var setError = stateError[1];
      var stateOpen = react.useState(null);
      var openId = stateOpen[0];
      var setOpenId = stateOpen[1];

      react.useEffect(function () {
        var alive = true;
        function load() {
          fetch("/ui-extras/cmd?action=runs", { headers: { Accept: "application/json" }, cache: "no-store" })
            .then(function (response) { return response.ok ? response.json() : Promise.reject(new Error("HTTP " + response.status)); })
            .then(function (body) {
              if (!alive) return;
              if (!body || body.ok !== true || !Array.isArray(body.runs)) { setError(t("jobsLoadFailed") + " ?"); return; }
              setError("");
              // A „külső" (folyamatlistából felismert) bejegyzés nem háttérmunka.
              setRuns(body.runs.filter(function (run) { return run && run.external !== true; }));
            })
            .catch(function (failure) {
              if (alive) setError(t("jobsLoadFailed") + " " + String(failure && failure.message ? failure.message : failure));
            });
        }
        load();
        var timer = setInterval(load, 2000);
        return function () { alive = false; clearInterval(timer); };
      }, []);

      var live = 0;
      for (var i = 0; i < runs.length; i++) { if (runs[i].alive === true) live++; }

      function shortPath(value) {
        var text = String(value || "");
        var parts = text.split(/[\\/]/u).filter(function (part) { return part.length > 0; });
        return parts.length > 0 ? parts[parts.length - 1] : text;
      }

      function clock(value) {
        var date = value ? new Date(value) : null;
        if (date == null || String(date) === "Invalid Date") return "";
        function pad(n) { return n < 10 ? "0" + n : String(n); }
        return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
      }

      var rows = runs.map(function (run) {
        var isOpen = openId === run.id;
        var output = typeof run.output === "string" ? run.output : "";
        var tail = output.length > 4000 ? output.slice(-4000) : output;
        return jsx.jsx("div", {
          key: run.id,
          style: { borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", padding: "8px 2px" },
          children: [
            jsx.jsx("div", {
              key: "row",
              style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
              children: [
                jsx.jsx("span", {
                  key: "dot",
                  title: run.alive === true ? t("jobsAlive") : t("jobsDone"),
                  style: {
                    width: "8px", height: "8px", borderRadius: "50%", flex: "none",
                    background: run.alive === true ? "var(--dsw-alias-state-success-primary, #3fa66b)" : "var(--dsw-alias-label-dimmed, #777)"
                  }
                }),
                jsx.jsx("span", { key: "label", style: { fontWeight: 600 }, children: String(run.label || run.id) }),
                jsx.jsx("span", { key: "ws", style: { opacity: 0.7 }, children: shortPath(run.workspace) }),
                jsx.jsx("span", { key: "id", style: { opacity: 0.45, fontFamily: "var(--dsw-font-mono, ui-monospace, monospace)", fontSize: "12px" }, children: String(run.id) }),
                jsx.jsx("span", { key: "time", style: { opacity: 0.55, fontSize: "12px" }, children: clock(run.startedAt) }),
                jsx.jsx("span", { key: "stat", style: { marginLeft: "auto", opacity: 0.75, fontSize: "12px" }, children: run.alive === true ? t("jobsAlive") : t("jobsDone") }),
                jsx.jsx("button", {
                  key: "toggle",
                  type: "button",
                  onClick: function () { setOpenId(isOpen ? null : run.id); },
                  style: { ...HEADER_BTN, minWidth: "26px", padding: "0 8px", fontSize: "12px" },
                  children: isOpen ? t("jobsHideOutput") : t("jobsShowOutput")
                })
              ]
            }),
            isOpen
              ? jsx.jsx("pre", {
                key: "out",
                style: {
                  margin: "8px 0 0", padding: "8px 10px", maxHeight: "220px", overflow: "auto",
                  background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08))",
                  borderRadius: "8px", fontFamily: "var(--dsw-font-mono, ui-monospace, monospace)",
                  fontSize: "12px", whiteSpace: "pre-wrap"
                },
                children: tail.length > 0 ? tail : t("jobsNoOutput")
              })
              : null
          ]
        });
      });

      return jsx.jsx("div", {
        style: { padding: "12px 16px", height: "100%", overflow: "auto", display: "flex", flexDirection: "column", gap: "8px" },
        children: [
          jsx.jsx("div", {
            key: "head",
            style: { display: "flex", alignItems: "baseline", gap: "10px" },
            children: [
              jsx.jsx("strong", { key: "title", children: t("view.jobs") }),
              jsx.jsx("span", { key: "count", style: { fontSize: "12px", opacity: 0.7 }, children: t("jobsRunningCount", { count: live }) }),
              jsx.jsx("span", { key: "hint", style: { fontSize: "12px", opacity: 0.5 }, children: t("jobsTabHint") })
            ]
          }),
          error.length > 0
            ? jsx.jsx("div", { key: "err", style: { color: "var(--dsw-alias-state-error-primary, #d33)", fontSize: "12px" }, children: error })
            : null,
          runs.length === 0
            ? jsx.jsx("div", { key: "empty", style: { opacity: 0.6, fontSize: "13px" }, children: t("jobsNone") })
            : jsx.jsx("div", { key: "rows", children: rows })
        ]
      });
    }

    // ── munkamenet-emlékezet (2026-11-18) ──────────────────────────────────
    //
    // MIÉRT KELL: a DSH kliens maga NEM tartja meg a megnyitott beszélgetést egy
    // teljes oldal-újratöltés után. A boot a `dsh-client-ui-workspace`
    // `watchNavigation()`-ján megy: ha nincs `sessions.current`, a
    // `recentWorkspace()`-re esik, és ott a `connectWorkspace()` egy ÜRES
    // sessiont nyit/csinál — ez a képernyőn a „Az ismeretlenbe” hero.
    //
    // A DshWindow viszont minden indításnál (és friss token érkezésekor)
    // ÚJRATÖLTI a paneleket, ezért egy DSH-leállítás + indítás után MINDEN panel
    // üres beszélgetésre esett, a korábbi munkamenetek elvesztek (mért eset:
    // 2026-11-18 15:03, a felhasználó jelzése). A kliensben nincs is rá
    // perzisztencia: egyetlen localStorage-kulcs van (`dsh.conversation.*`,
    // nézet és szélesség), a session-választás nem.
    //
    // A megoldás panelekent él: a paneleknek külön WebView2-profiljuk van
    // (state\webview2\pane-N), tehát a localStorage is külön — ide mentjük az
    // utolsó VALÓDI beszélgetést, és oldalbetöltésenként EGYSZER
    // visszaállítjuk. Így a token-újratöltés és a DSH-újraindítás is a helyére
    // tesz, nem az „Az ismeretlenbe” képernyőre.
    var SESSION_MEMORY_KEY = "dsh-ui-extras.last-session";

    /**
     * A visszaállítás időzített próbái (ms) — kötött szám, növekvő várakozás
     * (§1.7: nincs korlátlan újrapróbálkozás). A boot alatt a session-lista és a
     * `current` később áll be, ezért kell néhány késleltetett próba.
     */
    var SESSION_MEMORY_DELAYS = [500, 1500, 3000, 6000];

    /** Legfeljebb ennyi tényleges megnyitási kísérlet történhet. */
    var SESSION_MEMORY_MAX_OPEN = 3;

    /** Az elmentett munkamenet: `{ id, cwd, at }`, vagy null. */
    function readSessionMemory() {
      try {
        var raw = window.localStorage.getItem(SESSION_MEMORY_KEY);
        if (raw === null || raw === "") return null;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.id !== "string" || parsed.id.length === 0) return null;
        return parsed;
      } catch (error) {
        return null;
      }
    }

    /** Elmementi a megnyitott munkamenetet (változás esetén ír). */
    function writeSessionMemory(id, cwd) {
      try {
        var next = {
          id: String(id),
          cwd: typeof cwd === "string" ? cwd : "",
          at: Date.now()
        };
        var current = readSessionMemory();
        if (current !== null && current.id === next.id && current.cwd === next.cwd) return;
        window.localStorage.setItem(SESSION_MEMORY_KEY, JSON.stringify(next));
      } catch (error) { }
    }

    /** A jelenleg megnyitott session összegzése (byId bejegyzés), vagy null. */
    function sessionMemoryCurrent(sessions) {
      try {
        var snapshot = sessions.list.getSnapshot();
        if (!snapshot || snapshot.current === undefined || snapshot.current === null) return null;
        var entry = snapshot.byId ? snapshot.byId[snapshot.current] : undefined;
        return entry && typeof entry === "object" ? entry : null;
      } catch (error) {
        return null;
      }
    }

    /**
     * Megnyit egy sessiont a hivatalos navigáción át.
     *
     * A `uiWorkspace.openSession` ugyanaz, amit a bal oldalsáv kattintása hív
     * (session megnyitása + a jobb oldali panel bezárása); ha az a szolgáltatás
     * nem érhető el, a `sessions.open` a tartalék.
     *
     * @returns a használt út neve, vagy null, ha egyik sem működött.
     */
    function openRememberedSession(ctx, id) {
      try {
        var nav = null;
        try { nav = ctx.uiWorkspace || null; } catch (error) { }
        if (!nav && typeof ctx.get === "function") {
          try { nav = ctx.get("uiWorkspace"); } catch (error) { }
        }
        if (nav && typeof nav.openSession === "function") {
          nav.openSession(id);
          return "uiWorkspace";
        }
      } catch (error) {
        reportToHost("session memory: uiWorkspace.openSession", String(error && error.message ? error.message : error));
      }
      try {
        if (ctx.sessions && typeof ctx.sessions.open === "function") {
          var result = ctx.sessions.open(id);
          if (result && typeof result.catch === "function") result.catch(function () { });
          return "sessions.open";
        }
      } catch (error) {
        reportToHost("session memory: sessions.open", String(error && error.message ? error.message : error));
      }
      return null;
    }

    /**
     * Panelekent megjegyzi az utolsó valódi beszélgetést, és oldalbetöltésenként
     * egyszer visszaállítja.
     *
     * A „valódi” a lényeg: a boot által nyitott ÜRES sessiont (`blank: true`)
     * soha nem mentjük el helyként, különben a visszaállítás önmagát rontaná el.
     * Amint a felhasználó valódi beszélgetésbe lép, az lesz az emlékezet, és a
     * visszaállítás lezárul — a felhasználó későbbi navigálását nem bántjuk.
     *
     * @param ctx - a kliens gyökér-kontextusa.
     */
    function installSessionMemory(ctx) {
      var sessions = ctx && ctx.sessions ? ctx.sessions : null;
      if (!sessions || !sessions.list || typeof sessions.list.subscribe !== "function") return;
      var settled = false;
      var openAttempts = 0;

      /** Archivált-e a session (archiváltat nem nyitunk meg). */
      function isArchived(id) {
        try {
          var snapshot = ctx.workspaces && ctx.workspaces.list ? ctx.workspaces.list.getSnapshot() : null;
          if (!snapshot || !Array.isArray(snapshot.archivedSessionIds)) return false;
          return snapshot.archivedSessionIds.indexOf(id) !== -1;
        } catch (error) {
          return false;
        }
      }

      /** Ha már valódi session van megnyitva, azt menti és lezár. */
      function rememberCurrent() {
        var entry = sessionMemoryCurrent(sessions);
        if (entry === null || entry.blank === true) return false;
        writeSessionMemory(entry.id, entry.cwd);
        settled = true;
        return true;
      }

      function restoreOnce() {
        if (settled) return;
        var snapshot;
        try { snapshot = sessions.list.getSnapshot(); } catch (error) { return; }
        if (!snapshot || snapshot.phase !== "ready") return;
        if (rememberCurrent()) return;
        var saved = readSessionMemory();
        if (saved === null) { settled = true; return; }
        if (isArchived(saved.id)) { settled = true; return; }
        var summary = snapshot.byId ? snapshot.byId[saved.id] : undefined;
        // A lista a boot alatt még töltődhet: ilyenkor a következő próbáig várunk.
        if (summary === undefined || summary === null) return;
        if (summary.blank === true) { settled = true; return; }
        if (openAttempts >= SESSION_MEMORY_MAX_OPEN) { settled = true; return; }
        openAttempts += 1;
        var via = openRememberedSession(ctx, saved.id);
        if (via === null) { settled = true; return; }
        reportToHost("session memory", "visszaallitas: " + saved.id + " (" + via + ", proba " + openAttempts + ")");
      }

      function tick() {
        try { restoreOnce(); } catch (error) { }
      }

      // 1) A lista minden változására: ha valódi session lesz a `current`, az az
      //    emlékezet; ha üres session áll be, egyszer visszaállítunk.
      try {
        var dispose = sessions.list.subscribe(tick);
        if (typeof dispose === "function") {
          ctx.effect(function () { return dispose; }, "ui-extras: session memory");
        }
      } catch (error) {
        reportToHost("session memory: subscribe", String(error && error.message ? error.message : error));
      }

      // 2) Induló próbák: a boot során a `current` csak később áll be.
      for (var i = 0; i < SESSION_MEMORY_DELAYS.length; i++) {
        try { window.setTimeout(tick, SESSION_MEMORY_DELAYS[i]); } catch (error) { }
      }
    }

    /**
     * Register the extended row below the composer card, the corner controls,
     * hide the built-in pills, and publish the dictionaries.
     */
    // ═══════════════════════════════════════════════════════════════════════
    // MODELLFÉSZEK (composer): SZOLGÁLTATÓ → MODELL — KÉTSZINTŰ választás
    //
    // MIÉRT: a gyári választó (dsh-client-ui-model-selection,
    // `conversation.input.model`) egyetlen görgethető listába ömleszti MINDEN
    // szolgáltató modelljeit — a csoportcímek csak elválasztók. A felhasználó
    // 2026-11-19-én kérte: előbb SZOLGÁLTATÓT válasszon, és azon belül modellt.
    //
    // HOGYAN: a fészek a `conversation.input.model` slot EGYETLEN bejegyzése, a
    // slot-propsot a gyári plugin `inject`-je adja:
    //   { available, directory (store: getSnapshot/subscribe), load, select, t }
    // A gyári bejegyzés priority 0; a slot a LEGALACSONYABB prioritást
    // rendereli, ezért a miénk -100 — így árnyékolunk (lásd ui-extras „hide core
    // job chip” minta: azonos id + azonos priority = dob, más priority = csere).
    //
    // VISELKEDÉS: gyökér = „Modell: <jelenlegi> ›” (+ „Gondolkodás ›”, ha van
    // effort); „Modell” → szolgáltató-lista (név + darabszám) → az adott
    // szolgáltató modelljei (pipával) → kiválasztás ugyanazzal a `select`-tel,
    // amit a gyári fészek használ. Hiba/adathiány esetén a fészek LÁTHATÓ marad
    // (soha nem tűnik el csendben), a menü pedig magyarázó sort ír ki.
    // ═══════════════════════════════════════════════════════════════════════
    var seatH = react.createElement;

    var SEAT = {
      root: { minWidth: 0, position: "relative" },
      trigger: {
        minWidth: 0,
        maxWidth: "min(360px, 45cqw)",
        height: 28,
        color: "var(--dsw-alias-label-secondary)",
        cursor: "pointer",
        background: "transparent",
        border: "none",
        borderRadius: 24,
        outline: "none",
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "0 4px 0 8px",
        fontSize: 13,
        fontWeight: 500,
        lineHeight: "20px",
      },
      label: { textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, overflow: "hidden" },
      effort: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12, whiteSpace: "nowrap", flex: "0 0 auto" },
      chevron: { color: "var(--dsw-alias-label-tertiary)", flex: "0 0 auto", paddingRight: 4, fontSize: 11 },
      menu: {
        zIndex: 1100,
        background: "var(--dsw-specific-menu)",
        width: "min(340px, calc(100vw - 24px))",
        maxHeight: "min(360px, calc(100vh - 96px))",
        boxShadow: "var(--dsw-elevation-prominent)",
        color: "var(--dsw-alias-label-primary)",
        border: 0,
        borderRadius: 20,
        display: "flex",
        flexDirection: "column",
        padding: 4,
        position: "fixed",
        overflow: "hidden",
      },
      scroll: { overflowY: "auto", display: "flex", flexDirection: "column", minHeight: 0 },
      groupTitle: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12, lineHeight: "18px", padding: "8px 10px 4px" },
      cell: {
        width: "100%",
        minHeight: 40,
        color: "var(--dsw-alias-label-primary)",
        cursor: "pointer",
        textAlign: "left",
        background: "transparent",
        border: "none",
        borderRadius: 10,
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "0 10px",
        fontSize: 14,
        lineHeight: "22px",
        boxSizing: "border-box",
      },
      back: { color: "var(--dsw-alias-label-tertiary)", fontSize: 13 },
      cellLabel: { whiteSpace: "nowrap", flex: "0 0 auto" },
      cellValue: {
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        textAlign: "right",
        minWidth: 0,
        color: "var(--dsw-alias-label-tertiary)",
        flex: "1 1 auto",
        overflow: "hidden",
      },
      check: { color: "var(--dsw-alias-label-primary)", flex: "0 0 18px", textAlign: "center", fontSize: 13 },
      empty: { color: "var(--dsw-alias-label-tertiary)", padding: 10, fontSize: 13, lineHeight: "20px" },
    };

    /** A store pillanatképéből normalizált csoportok (szolgáltató → modellek). */
    function seatGroups(state) {
      var groups = (state && state.groups) || [];
      var out = [];
      for (var i = 0; i < groups.length; i += 1) {
        var group = groups[i] || {};
        var models = group.models || [];
        var list = [];
        for (var j = 0; j < models.length; j += 1) {
          var model = models[j] || {};
          if (!model.id) continue;
          list.push({ id: String(model.id), name: String(model.name || model.id), reasoning: model.reasoning });
        }
        if (list.length === 0) continue;
        out.push({ id: String(group.id || ""), name: String(group.name || group.id || "?"), models: list });
      }
      return out;
    }

    /** A jelenleg kiválasztott modell (csoport + modell), ha a listában van. */
    function seatCurrent(groups, current) {
      if (!current || !current.provider || !current.model) return undefined;
      for (var i = 0; i < groups.length; i += 1) {
        var group = groups[i];
        if (group.id !== current.provider) continue;
        for (var j = 0; j < group.models.length; j += 1) {
          if (group.models[j].id === current.model) return { group: group, model: group.models[j] };
        }
      }
      return undefined;
    }

    /** Egy kattintható menüsor (az inline stílusok miatt nincs CSS-osztály). */
    function seatRow(key, style, onClick, children, extra) {
      var props = { key: key, type: "button", onClick: onClick, style: style };
      if (extra) {
        for (var name in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, name)) props[name] = extra[name];
        }
      }
      return seatH.apply(null, ["button", props].concat(children));
    }

    /**
     * A menü sorai pane-enként — TISZTA függvény, ezért böngésző nélkül
     * tesztelhető. A sorok: link (tovább egy pane-re), back, choice (kiválaszt),
     * title/note (magyarázat).
     * @param pane - "root" | "providers" | "provider:<id>" | "effort".
     * @param view - { groups, current, reasoning, effort, effortLabel, modelLabel }.
     */
    function seatPaneRows(pane, view) {
      var rows = [];
      var groups = view.groups || [];
      var current = view.current;
      if (pane === "root") {
        rows.push({ key: "row-model", kind: "link", label: "Modell", value: view.modelLabel, target: "providers" });
        if (view.reasoning) {
          rows.push({
            key: "row-effort",
            kind: "link",
            label: "Gondolkodás",
            value: view.effortLabel === undefined ? "szolgáltató szerint" : view.effortLabel,
            target: "effort",
          });
        }
        rows.push({ key: "hint", kind: "note", text: "Előbb szolgáltató, utána modell." });
        return rows;
      }
      if (pane === "providers") {
        rows.push({ key: "back", kind: "back", label: "‹ Vissza", target: "root" });
        if (groups.length === 0) {
          rows.push({ key: "empty", kind: "note", text: "Nincs betöltött szolgáltató — hálózati hiba vagy hiányzó kulcs." });
        }
        for (var i = 0; i < groups.length; i += 1) {
          var group = groups[i];
          var here = current && current.provider === group.id;
          rows.push({
            key: "group:" + group.id,
            kind: "link",
            label: group.name + (here ? " •" : ""),
            value: group.models.length + " modell",
            target: "provider:" + group.id,
          });
        }
        return rows;
      }
      if (pane.indexOf("provider:") === 0) {
        var wanted = pane.slice("provider:".length);
        var active = null;
        for (var j = 0; j < groups.length; j += 1) {
          if (groups[j].id === wanted) active = groups[j];
        }
        rows.push({ key: "back", kind: "back", label: "‹ Szolgáltatók", target: "providers" });
        rows.push({ key: "title", kind: "title", text: active ? active.name : wanted });
        if (active) {
          for (var m = 0; m < active.models.length; m += 1) {
            var model = active.models[m];
            var selected = current && current.provider === active.id && current.model === model.id;
            rows.push({
              key: "model:" + model.id,
              kind: "choice",
              label: model.name,
              selected: selected === true,
              selection: { provider: active.id, model: model.id },
            });
          }
        }
        return rows;
      }
      if (pane === "effort") {
        var efforts = (view.reasoning && view.reasoning.efforts) || [];
        rows.push({ key: "back", kind: "back", label: "‹ Vissza", target: "root" });
        if (view.reasoning && view.reasoning.defaultEffort === undefined) {
          rows.push({
            key: "effort:default",
            kind: "choice",
            label: "szolgáltató szerint",
            selected: view.effort === undefined,
            selection: { provider: current && current.provider, model: current && current.model },
          });
        }
        for (var e = 0; e < efforts.length; e += 1) {
          var level = efforts[e];
          rows.push({
            key: "effort:" + level.id,
            kind: "choice",
            label: level.name,
            selected: view.effort === level.id,
            selection: {
              provider: current && current.provider,
              model: current && current.model,
              reasoningEffort: level.id,
            },
          });
        }
        return rows;
      }
      return rows;
    }

    /**
     * Tartalék fészek, ha a menü felépítése elszáll: a modell NEVE látszik,
     * a vezérlő letiltva. Azért külön komponens, mert így a React a hook-
     * állapotot eldobja (nincs hook-sorszám-ütközés), és a compose NEM törik el.
     * MÉRT HIBA (2026-11-19): a modellválasztó teljesen eltűnt a compose-ból,
     * mert a fészek renderelése kivételt dobott.
     * @param props - { label, reason }.
     */
    function SeatFallback(props) {
      var label = (props && props.label) || "Modell";
      var title = (props && props.reason) ? ("A modellválasztó nem épült fel: " + props.reason) : "A modellválasztó nem épült fel; a hiba a host naplójában van.";
      return seatH("div", { style: SEAT.root },
        seatH("button", { type: "button", style: SEAT.trigger, disabled: true, title: title }, label));
    }

    /**
     * Hibatűrő burok a fészek körül: hiba esetén LÁTSZÓ felirat marad, mert az
     * árnyékolt gyári bejegyzés nem tud visszajönni.
     * @param props - a gyári slot-szerződés.
     */
    function ModelSeat(props) {
      try {
        return ModelSeatInner(props);
      } catch (error) {
        var reason = String((error && error.message) || error);
        safeRun("model seat render", function () {
          reportToHost("model seat", reason);
        });
        var label = "Modell";
        try {
          var snapshot = props && props.directory && typeof props.directory.getSnapshot === "function"
            ? props.directory.getSnapshot()
            : undefined;
          var groups = seatGroups(snapshot);
          var hit = seatCurrent(groups, snapshot && snapshot.current);
          if (hit) label = hit.model.name;
          else if (snapshot && snapshot.current && snapshot.current.model) label = String(snapshot.current.model);
        } catch (inner) { /* marad a "Modell" felirat */ }
        return seatH(SeatFallback, { label: label, reason: reason });
      }
    }

    /**
     * A composer modellfészke: szolgáltató-választó, majd azon belül modell.
     * @param props - a gyári slot-szerződés: available/directory/load/select/t.
     */
    function ModelSeatInner(props) {
      var directory = props.directory;
      var available = props.available !== false;
      var load = typeof props.load === "function" ? props.load : function () {};
      var select = typeof props.select === "function" ? props.select : function () { return Promise.resolve(false); };

      var versionState = react.useState(0);
      var setVersion = versionState[1];
      var openState = react.useState(false);
      var open = openState[0];
      var setOpen = openState[1];
      var paneState = react.useState("root");
      var pane = paneState[0];
      var setPane = paneState[1];
      var posState = react.useState(null);
      var pos = posState[0];
      var setPos = posState[1];
      var triggerRef = react.useRef(null);
      var menuRef = react.useRef(null);
      var noticeState = react.useState("");
      var notice = noticeState[0];
      var setNotice = noticeState[1];

      react.useEffect(function () {
        if (!directory || typeof directory.subscribe !== "function") return undefined;
        var stop = directory.subscribe(function () {
          setVersion(function (value) { return value + 1; });
        });
        return function () {
          if (typeof stop === "function") stop();
        };
      }, [directory]);

      var snapshot = directory && typeof directory.getSnapshot === "function" ? directory.getSnapshot() : undefined;
      var groups = seatGroups(snapshot);
      var current = snapshot && snapshot.current;
      var hit = seatCurrent(groups, current);
      var modelLabel = hit ? hit.model.name : current && current.model ? String(current.model) : "Modell választása";
      var reasoning = hit ? hit.model.reasoning : undefined;
      var effort = current && current.reasoningEffort;
      var effortLabel;
      if (reasoning && effort !== undefined) {
        var effortsAll = reasoning.efforts || [];
        for (var eli = 0; eli < effortsAll.length; eli += 1) {
          if (effortsAll[eli].id === effort) { effortLabel = effortsAll[eli].name; break; }
        }
        if (effortLabel === undefined) effortLabel = effort;
      }

      react.useEffect(function () {
        if (!open) return undefined;
        function outside(event) {
          var target = event && event.target;
          var trigger = triggerRef.current;
          if (trigger && typeof trigger.contains === "function" && trigger.contains(target)) return;
          if (target && typeof target.closest === "function" && target.closest("[data-dsh-model-seat]")) return;
          setOpen(false);
          setPane("root");
        }
        function keydown(event) {
          if (event && (event.key === "Escape" || event.keyCode === 27)) {
            setOpen(false);
            setPane("root");
          }
        }
        document.addEventListener("mousedown", outside);
        document.addEventListener("keydown", keydown);
        return function () {
          document.removeEventListener("mousedown", outside);
          document.removeEventListener("keydown", keydown);
        };
      }, [open]);

      react.useEffect(function () {
        if (!open) { setPos(null); return undefined; }
        function place() {
          var trigger = triggerRef.current;
          if (!trigger || typeof trigger.getBoundingClientRect !== "function") return;
          var rect = trigger.getBoundingClientRect();
          var width = 340;
          var height = menuRef.current && menuRef.current.offsetHeight ? menuRef.current.offsetHeight : 320;
          var margin = 12;
          var viewportW = (typeof window !== "undefined" && window.innerWidth) || 1280;
          var viewportH = (typeof window !== "undefined" && window.innerHeight) || 800;
          var left = Math.max(margin, Math.min(rect.right - width, viewportW - width - margin));
          var top = Math.max(margin, Math.min(rect.top - 8 - height, viewportH - height - margin));
          setPos({ left: left, top: top });
        }
        place();
        if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("resize", place);
        return function () {
          if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("resize", place);
        };
      }, [open, pane, snapshot]);

      if (!available) return null;

      function close() {
        setOpen(false);
        setPane("root");
      }

      function choose(selection) {
        var result = select(selection);
        if (result && typeof result.then === "function") {
          result.then(function (ok) {
            if (ok === false) setNotice("A váltás nem sikerült — a szolgáltató katalógusa nem töltődött be.");
            else { setNotice(""); close(); }
          });
        } else {
          close();
        }
      }

      function openMenu() {
        setPane("root");
        setNotice("");
        setOpen(true);
        load();
      }

      var trigger = seatH("div", { style: SEAT.root },
        seatH("button", {
          ref: triggerRef,
          type: "button",
          style: SEAT.trigger,
          title: modelLabel,
          "aria-haspopup": "menu",
          "aria-expanded": open,
          disabled: props.locked === true,
          onClick: function () { if (open) close(); else openMenu(); },
        },
          seatH("span", { key: "lbl", style: SEAT.label }, modelLabel),
          effortLabel !== undefined ? seatH("span", { key: "eff", style: SEAT.effort }, effortLabel) : null,
          seatH("span", { key: "chev", style: SEAT.chevron }, open ? "▴" : "▾")));

      if (!open) return trigger;

      // A pane-ek SORAI tisztán számolhatók (seatPaneRows), így a
      // „előbb szolgáltató, utána modell” viselkedés böngésző nélkül tesztelhető.
      var rows = seatPaneRows(pane, {
        groups: groups,
        current: current,
        reasoning: reasoning,
        effort: effort,
        effortLabel: effortLabel,
        modelLabel: modelLabel,
      });
      var body = [];
      for (var ri = 0; ri < rows.length; ri += 1) {
        (function (row) {
          if (row.kind === "note" || row.kind === "title") {
            body.push(seatH("div", { key: row.key, style: row.kind === "title" ? SEAT.groupTitle : SEAT.empty }, row.text));
            return;
          }
          if (row.kind === "back") {
            body.push(seatRow(row.key, SEAT.cell, function () { setPane(row.target); }, [
              seatH("span", { key: "b", style: SEAT.back }, row.label),
            ], { role: "menuitem" }));
            return;
          }
          if (row.kind === "link") {
            body.push(seatRow(row.key, SEAT.cell, function () { setPane(row.target); }, [
              seatH("span", { key: "n", style: SEAT.cellLabel }, row.label),
              seatH("span", { key: "v", style: SEAT.cellValue }, row.value),
              seatH("span", { key: "c", style: SEAT.cellChevron }, "›"),
            ], { role: "menuitem" }));
            return;
          }
          // kind === "choice": modell vagy effort szint, pipával
          body.push(seatRow(row.key, SEAT.cell, function () { choose(row.selection); }, [
            seatH("span", { key: "n", style: SEAT.label, title: row.label }, row.label),
            seatH("span", { key: "c", style: SEAT.check }, row.selected ? "✓" : ""),
          ], { role: "menuitemradio", "aria-checked": row.selected === true, title: row.label }));
        })(rows[ri]);
      }

      if (notice) body.push(seatH("div", { key: "notice", style: SEAT.empty }, notice));

      var menu = seatH("div", {
        key: "menu",
        ref: menuRef,
        "data-dsh-model-seat": "menu",
        role: "menu",
        style: Object.assign({}, SEAT.menu, pos ? { left: pos.left + "px", top: pos.top + "px" } : { visibility: "hidden", left: 0, top: 0 }),
      }, seatH("div", { key: "scroll", style: SEAT.scroll }, body));

      var portal = reactDom && typeof reactDom.createPortal === "function"
        ? reactDom.createPortal(menu, document.body)
        : menu;

      return seatH("div", { style: SEAT.root }, trigger, portal);
    }

    function apply(ctx) {
      // The terminal paints its own paper (see TERM_PALETTES) and asks the theme
      // service which scheme to paint; the module-level ref is how a component
      // defined outside this function can reach it.
      themeServiceRef.current = ctx.theme || null;
      sessionsServiceRef.current = ctx.sessions || null;
      // Munkamenet-emlékezet: a panelek WebView2-profiljában (localStorage)
      // megjegyzi az utolsó valódi beszélgetést, és oldalbetöltésenként egyszer
      // visszaállítja. Enélkül minden DSH-újraindítás „Az ismeretlenbe” volt.
      installSessionMemory(ctx);
      // A Git panel „FTP deploy" gombja ezen át nyitja meg az FTP fület (a fület a
      // `dsh-ftp-deploy` plugin regisztrálja, ezért itt csak a nyitó hívást adjuk).
      ftpOpenRef.current = function () {
        try {
          if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === "function") ctx.sidebarRight.openTab("ftp");
        } catch (error) {
          /* ha nincs ilyen fül, a gomb nem tesz semmit */
        }
      };

      // Any uncaught error inside this bundle lands in the host log, so a broken
      // client build is diagnosable without opening DevTools. Installed once.
      try {
        if (!window.__dshUiExtrasErrorHooks) {
          window.__dshUiExtrasErrorHooks = true;
          window.addEventListener("error", function (event) {
            reportToHost("window error", String(event.message) + " @ " + String(event.filename) + ":" + String(event.lineno));
          });
          window.addEventListener("unhandledrejection", function (event) {
            var reason = event.reason;
            reportToHost("unhandled rejection", String(reason && reason.stack ? reason.stack : reason));
          });
        }
      } catch (error) { }

      /**
       * Debug handle for driving this page from the outside.
       *
       * Why it exists: the host cannot see the browser, and some failures (a
       * blocked main thread, a missing slot) leave no trace in any log. The
       * harness's own probes load the page with `?dsh-ui-extras-debug=1` and
       * then speak to the live services through this handle.
       *
       * It is deliberately flag-gated: without the query parameter nothing is
       * published, so an ordinary page (or any script that happens to run in it)
       * never gets the client context.
       */
      try {
        // Two sources, because the address bar is not reliable: the shell may
        // clean it before this bundle is evaluated. The localStorage key is what
        // the harness's own browser probes set before reloading the page.
        var debugWanted = false;
        try {
          debugWanted = new URLSearchParams(__dshUiExtrasSearchAtLoad).get("dsh-ui-extras-debug") === "1";
        } catch (error) { }
        if (!debugWanted) {
          try { debugWanted = window.localStorage.getItem("dsh-ui-extras.debug") === "1"; } catch (error) { }
        }
        if (debugWanted) {
          window.__dshUiExtrasDebug = {
            context: ctx,
            phase: readConversationPhase,
            createWorkspace: function (path) { return ctx.workspaces.create({ path: path }); },
            counters: function () {
              return {
                controls: document.querySelectorAll('[data-dsh-ui-extras="corner-controls"]').length,
                stats: document.querySelectorAll('[data-dsh-ui-extras="stats"]').length,
                phase: readConversationPhase()
              };
            }
          };
          reportToHost("debug handle", "published for dsh-ui-extras-debug=1");
        }
      } catch (error) {
        reportToHost("debug handle", "failed: " + String(error && error.message ? error.message : error));
      }

      ctx.effect(function () {
        return ctx.locale.register(NS, { hu: hu, en: en });
      }, "ui-extras: dictionaries");

      // ------------------------------------------------- alügynökök fül
      //
      // UGYANAZ AZ ADAT, amit a fejléc „N alügynök ⌄" sora mutat
      // (`useSessions(state => state.subagentsByParent[sessionId])` katalógus +
      // `state.byId` session-összegzések) — csak fülön, teljes listával,
      // kattintható sorokkal. A fejléc-sort a
      // `conversation.session.header.lineage` (single) slot ALACSONYABB
      // prioritású árnyékolása rejti el (a legalacsonyabb prioritás renderel).
      var SUBAGENTS_EMPTY = [];

      /** Alügynök-gyerekek a session-összegzésekből (a katalógus tartaléka). */
      function subagentChildren(summaries, parentId) {
        var rows = [];
        if (summaries === null || parentId === null) return rows;
        var keys = Object.keys(summaries);
        for (var i = 0; i < keys.length; i++) {
          var summary = summaries[keys[i]];
          if (!summary || summary.origin !== "subagent") continue;
          if (summary.parentId !== parentId) continue;
          rows.push(summary);
        }
        return rows;
      }

      function subagentTokens(summary) {
        var usage = summary && summary.projectionValues ? summary.projectionValues.tokenUsage : null;
        if (usage === null || usage === void 0) return "";
        var total = typeof usage.total === "number" ? usage.total : (Number(usage.input) || 0) + (Number(usage.output) || 0);
        if (!(total > 0)) return "";
        return total.toLocaleString("hu-HU") + " token";
      }

      function subagentLabel(entry, summary) {
        if (entry && typeof entry.label === "string" && entry.label !== "") return entry.label;
        if (summary && typeof summary.title === "string" && summary.title !== "") return summary.title;
        var id = entry && entry.id ? String(entry.id) : (summary && summary.id ? String(summary.id) : "?");
        return id.length > 18 ? id.slice(0, 8) + "…" + id.slice(-4) : id;
      }

      function openSubagent(address) {
        try {
          var service = sessionsServiceRef.current;
          if (service && typeof service.openSubagent === "function") service.openSubagent(address);
        } catch (error) {
          reportToHost("open subagent failed", String(error && error.message ? error.message : error));
        }
      }

      function refreshSubagents(sessionId) {
        try {
          var service = sessionsServiceRef.current;
          if (service && typeof service.refreshSubagents === "function" && sessionId !== null) {
            service.refreshSubagents(sessionId);
          }
        } catch (error) {
          reportToHost("refresh subagents failed", String(error && error.message ? error.message : error));
        }
      }

      /**
       * Az alügynök-fül tartalma.
       *
       * Adat: `subagentsByParent[sessionId]` (a gyári katalógus) — ha az még nem
       * töltődött, a `byId` session-összegzésekből állítjuk elő ugyanazt a listát,
       * hogy a fül SOHA ne legyen üres, ha vannak alügynökök.
       */
      function SubagentsView(props) {
        var t = props && typeof props.t === "function" ? props.t : function (key) { return key; };
        var sessionId = props && props.sessionId !== void 0 && props.sessionId !== null ? props.sessionId : null;
        var useSessions = props && typeof props.useSessions === "function" ? props.useSessions : null;

        var catalogs = useSessions !== null
          ? useSessions(function (state) { return state && state.subagentsByParent ? state.subagentsByParent : null; })
          : null;
        var summaries = useSessions !== null
          ? useSessions(function (state) { return state && state.byId ? state.byId : null; })
          : null;

        var catalog = catalogs !== null && sessionId !== null ? catalogs[sessionId] : null;
        var declared = [];
        if (catalog && Array.isArray(catalog.entries)) {
          for (var i = 0; i < catalog.entries.length; i++) {
            var entry = catalog.entries[i];
            if (entry && entry.kind === "child") declared.push(entry);
          }
        }
        var fallback = subagentChildren(summaries, sessionId);
        var useDeclared = declared.length > 0;
        var count = useDeclared ? declared.length : fallback.length;
        var catalogState = catalog && typeof catalog.state === "string" ? catalog.state : "";
        var errorText = catalog && catalog.state === "error" && catalog.error && catalog.error.message
          ? String(catalog.error.message)
          : "";

        var rows = [];
        for (var s = 0; s < (useDeclared ? declared.length : fallback.length); s++) {
          var source = useDeclared ? declared[s] : fallback[s];
          var childId = useDeclared ? source.id : source.id;
          var summary = summaries !== null && childId !== void 0 ? summaries[childId] : null;
          var label = useDeclared ? subagentLabel(source, summary) : subagentLabel(null, source);
          var mode = source && typeof source.mode === "string" ? source.mode : "";
          var status = summary && typeof summary.status === "string" ? summary.status : "";
          var fullId = String(childId === void 0 ? "" : childId);
          var address = { parentSessionId: sessionId, childSessionId: childId };
          if (mode !== "") address.mode = mode;
          rows.push(jsx.jsx("div", {
            key: "sa-" + fullId + "-" + String(s),
            title: t("subagentsOpen"),
            onClick: function (clickedAddress) {
              return function () { openSubagent(clickedAddress); };
            }(address),
            style: {
              display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap",
              padding: "7px 4px", cursor: "pointer",
              borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))"
            },
            children: [
              jsx.jsx("span", {
                key: "dot",
                style: { fontSize: "11px", color: status === "running" ? "var(--dsw-alias-state-success-primary, #2a2)" : "var(--dsw-alias-label-tertiary, #888)" },
                children: status === "running" ? "\u25CF" : "\u25CB"
              }),
              jsx.jsx("span", {
                key: "label",
                style: { fontSize: "12px", flex: "1 1 200px", minWidth: "0px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                children: label
              }),
              mode !== ""
                ? jsx.jsx("code", { key: "mode", style: { fontSize: "11px", padding: "0 6px", borderRadius: "5px", background: "var(--dsw-alias-fill-l2, rgba(127,127,127,.16))" }, children: mode })
                : null,
              jsx.jsx("span", { key: "tokens", style: { fontSize: "11px", opacity: 0.65, fontVariantNumeric: "tabular-nums" }, children: subagentTokens(summary) }),
              status !== ""
                ? jsx.jsx("span", { key: "status", style: { fontSize: "11px", opacity: 0.8 }, children: status })
                : null
            ]
          }));
        }

        return jsx.jsx("div", {
          style: { padding: "12px 16px", height: "100%", overflow: "auto", display: "flex", flexDirection: "column", gap: "8px" },
          children: [
            jsx.jsx("div", {
              key: "head",
              style: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap" },
              children: [
                jsx.jsx("strong", { key: "title", children: t("view.subagents") }),
                jsx.jsx("span", { key: "count", style: { fontSize: "12px", opacity: 0.7 }, children: t("subagentsCount", { count: count }) }),
                jsx.jsx("span", { key: "hint", style: { fontSize: "12px", opacity: 0.5 }, children: t("subagentsHint") }),
                jsx.jsx("button", {
                  key: "refresh",
                  type: "button",
                  onClick: function () { refreshSubagents(sessionId); },
                  style: { marginLeft: "auto", fontSize: "11px", padding: "2px 8px", borderRadius: "6px", cursor: "pointer", background: "var(--dsw-alias-fill-l2, rgba(127,127,127,.16))", border: "0", color: "inherit" },
                  children: t("subagentsRefresh")
                })
              ]
            }),
            errorText !== ""
              ? jsx.jsx("div", { key: "err", style: { color: "var(--dsw-alias-state-error-primary, #d33)", fontSize: "12px" }, children: t("subagentsLoadFailed") + " " + errorText })
              : null,
            rows.length > 0
              ? jsx.jsx("div", { key: "rows", children: rows })
              : jsx.jsx("div", { key: "empty", style: { opacity: 0.6, fontSize: "13px" }, children: catalogState === "loading" ? t("subagentsLoading") : t("subagentsEmpty") })
          ]
        });
      }

      safeRun("subagents view inject", function () {
        var tSub = ctx.locale.bind(NS);
        ctx.slots.inject("conversation.view", function () {
          return ctx.slots.register({
            name: "conversation.view",
            id: "uix-subagents",
            order: 30,
            locale: NS,
            label: function () { return tSub("view.subagents"); },
            inject: function () { return { t: tSub }; }
          }, SubagentsView);
        });
      });

      // A fejléc „N alügynök ⌄" sora: a `conversation.session.header.lineage`
      // SINGLE slot, ezért (az id nélküli single szabály szerint) a
      // duplikáció-ellenőrzés a prioritáson megy — alacsonyabb prioritással
      // árnyékoljuk, és a legalacsonyabb renderel.
      safeRun("hide header subagent lineage", function () {
        ctx.slots.inject("conversation.session.header.lineage", function () {
          return ctx.slots.register({
            name: "conversation.session.header.lineage",
            priority: -100,
            locale: NS
          }, function HiddenLineage() { return null; });
        });
      });

      // ─────────── a composer modellfészke: SZOLGÁLTATÓ → MODELL (kétszintű)
      //
      // A gyári bejegyzés (priority 0) helyett a miénk renderel, mert a slot a
      // legalacsonyabb prioritású bejegyzést rajzolja. Az adatokat (elérhető-e,
      // directory-store, load, select) a gyári plugin `inject`-je adja — azt
      // itt MI adjuk tovább, ugyanazzal a szerződéssel, hogy a `select` a közös
      // ModelDirectory-n menjen (a /model popuppal közös állapot).
      safeRun("model seat: provider first", function () {
        // FONTOS (mért hiba, 2026-11-19): a szolgáltatást NEM `ctx.get(...)`-tel
        // kell kérni — ilyen accessor nincs, ezért a fészek `available:false`-t
        // kapott és `null`-t renderelt, az árnyékolt gyári bejegyzés miatt pedig
        // ELTŰNT a modellválasztó. A gyári plugin is `ctx.inject([...])`-tel
        // szerzi meg ugyanezeket; a callback csak akkor fut, ha MINDKÉT
        // szolgáltatás él — így hiba esetén a gyári fészek marad.
        ctx.inject(["slots", "modelDirectories"], function (scope) {
          var models = scope.modelDirectories;
          if (!models || typeof models.directoryFor !== "function") {
            reportToHost("model seat", "a modelDirectories szolgáltatás nem ad directoryFor-t; a gyári fészek marad");
            return;
          }
          scope.slots.inject("conversation.input.model", function () {
            return scope.slots.register({
              name: "conversation.input.model",
              priority: -100,
              locale: NS,
              inject: function (sessionId) {
                var directory = models.directoryFor(sessionId);
                var available = true;
                try {
                  var sessions = scope.sessions;
                  if (sessions && typeof sessions.subagentAddress === "function") {
                    available = sessions.subagentAddress(sessionId) === undefined;
                  }
                } catch (error) { /* maradjon elérhető */ }
                return {
                  available: available,
                  directory: directory.store,
                  load: function () {
                    if (available) directory.load().catch(function () { });
                  },
                  select: function (selection) {
                    if (!available) return Promise.resolve(false);
                    return directory.select(selection).then(function () { return true; }, function () { return false; });
                  }
                };
              }
            }, ModelSeat);
          });
        });
      });

      // ------------------------------------------------- háttérmunkák fül
      //
      // A fül a SESSION háttérmunkáit mutatja — ugyanazt az adatot, amit a felső
      // sor gyári jelzője olvas (`useSessions(...).jobsBySession[sessionId]`),
      // plusz külön szakaszban a terminál-panelből indított futásokat.
      //
      // MIÉRT: a korábbi változat CSAK a panel-futásokat kérte le a hostról,
      // ezért üresnek tűnt, miközben a jelző 2 munkát számolt. MÉRT ESET
      // (2026-11-16, felhasználói visszajelzés): „üres az új háttérmunkák fül
      // mögötti oldal, és továbbra is látszanak a background jobs üzenetek".
      //
      // BIZTONSÁGI HÁLÓ: a nézet SOHA nem lehet üres — hibánál is kiírja a
      // hibaüzenetet. A láthatatlan tartalom a legrosszabb diagnózis.
      var JOBS_EMPTY = [];

      function jobsPad2(n) { return n < 10 ? "0" + n : String(n); }

      function jobsDuration(ms) {
        if (!(ms > 0)) return "";
        var total = Math.floor(ms / 1000);
        var hours = Math.floor(total / 3600);
        var minutes = Math.floor(total / 60) % 60;
        var seconds = total % 60;
        return hours > 0
          ? hours + ":" + jobsPad2(minutes) + ":" + jobsPad2(seconds)
          : minutes + ":" + jobsPad2(seconds);
      }

      function jobsStatusKey(status) {
        if (status === "running") return "jobsStatusRunning";
        if (status === "stopping") return "jobsStatusStopping";
        return "jobsStatusDone";
      }

      function jobsClock(value) {
        var date = value ? new Date(value) : null;
        if (date === null || String(date) === "Invalid Date") return "";
        return jobsPad2(date.getHours()) + ":" + jobsPad2(date.getMinutes()) + ":" + jobsPad2(date.getSeconds());
      }

      function jobsTail(value) {
        var output = typeof value === "string" ? value : "";
        return output.length > 4000 ? output.slice(-4000) : output;
      }

      function JobsView2(props) {
        var t = props && typeof props.t === "function" ? props.t : function (key) { return key; };
        var sessionId = props && props.sessionId !== void 0 ? props.sessionId : null;
        var useSessions = props && typeof props.useSessions === "function" ? props.useSessions : null;

        // 1) A beszélgetés háttérmunkái: a gyári jelző PONTOS adatforrása.
        var jobs = JOBS_EMPTY;
        if (useSessions !== null) {
          var selected = useSessions(function (state) {
            var bySession = state && state.jobsBySession ? state.jobsBySession : null;
            var list = bySession !== null && sessionId !== null ? bySession[sessionId] : null;
            return Array.isArray(list) ? list : JOBS_EMPTY;
          });
          if (Array.isArray(selected)) jobs = selected;
        }

        // 2) A terminál-panel futásai (külön szakasz; a host the nyilvántartja).
        var stateRuns = react.useState(JOBS_EMPTY);
        var panelRuns = stateRuns[0];
        var setPanelRuns = stateRuns[1];
        var stateError = react.useState("");
        var error = stateError[0];
        var setError = stateError[1];
        var stateOpen = react.useState(null);
        var openId = stateOpen[0];
        var setOpenId = stateOpen[1];
        var stateNow = react.useState(Date.now());
        var now = stateNow[0];
        var setNow = stateNow[1];

        react.useEffect(function () {
          var timer = setInterval(function () { setNow(Date.now()); }, 1000);
          return function () { clearInterval(timer); };
        }, []);

        react.useEffect(function () {
          var alive = true;
          function load() {
            fetch("/ui-extras/cmd?action=runs", { headers: { Accept: "application/json" }, cache: "no-store" })
              .then(function (response) { return response.ok ? response.json() : Promise.reject(new Error("HTTP " + response.status)); })
              .then(function (body) {
                if (!alive) return;
                if (!body || body.ok !== true || !Array.isArray(body.runs)) { setError(t("jobsLoadFailed")); return; }
                setError("");
                setPanelRuns(body.runs.filter(function (run) { return run && run.external !== true; }));
              })
              .catch(function (failure) {
                if (!alive) return;
                setError(t("jobsLoadFailed") + " " + String(failure && failure.message ? failure.message : failure));
              });
          }
          load();
          var timer = setInterval(load, 5000);
          return function () { alive = false; clearInterval(timer); };
        }, []);

        // --- sorok: session-háttérmunkák ---
        var liveJobs = 0;
        var jobRows = [];
        for (var i = 0; i < jobs.length; i++) {
          var job = jobs[i] || {};
          var live = job.status === "running" || job.status === "stopping";
          if (live) liveJobs += 1;
          var startedAt = Number(job.startedAt) || 0;
          var finishedAt = Number(job.finishedAt) || 0;
          var elapsed = startedAt > 0 ? ((live ? now : (finishedAt > 0 ? finishedAt : now)) - startedAt) : 0;
          var recovered = job.kind === "recovered";
          jobRows.push(jsx.jsx("div", {
            key: "job-" + String(i),
            style: { borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", padding: "7px 2px" },
            children: [
              jsx.jsx("div", {
                key: "row",
                style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
                children: [
                  jsx.jsx("span", {
                    key: "dot",
                    title: live ? t("jobsAlive") : t("jobsDone"),
                    style: { fontSize: "11px", color: live ? "var(--dsw-alias-state-success-primary, #2a2)" : "var(--dsw-alias-label-tertiary, #888)" },
                    children: live ? "\u25CF" : "\u25CB"
                  }),
                  jsx.jsx("code", {
                    key: "kind",
                    style: { fontSize: "11px", padding: "0 6px", borderRadius: "5px", background: "var(--dsw-alias-fill-l2, rgba(127,127,127,.16))" },
                    children: String(job.kind || "?")
                  }),
                  jsx.jsx("span", {
                    key: "label",
                    title: String(job.label || ""),
                    style: { fontFamily: "var(--dsw-font-mono, monospace)", fontSize: "12px", flex: "1 1 180px", minWidth: "0px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                    children: String(job.label || job.id || "?")
                  }),
                  jsx.jsx("span", { key: "status", style: { fontSize: "11px", opacity: 0.8 }, children: t(jobsStatusKey(job.status)) }),
                  jsx.jsx("span", { key: "dur", style: { fontSize: "11px", opacity: 0.6, fontVariantNumeric: "tabular-nums" }, children: jobsDuration(elapsed) })
                ]
              }),
              jsx.jsx("div", {
                key: "ident",
                style: { fontSize: "11px", opacity: 0.45, fontFamily: "var(--dsw-font-mono, monospace)" },
                children: [String(job.id || ""), startedAt > 0 ? "  ·  " + jobsClock(startedAt) : ""].join("")
              }),
              recovered ? jsx.jsx("div", { key: "note", style: { fontSize: "11px", opacity: 0.55 }, children: t("jobsRecoveredNote") }) : null
            ]
          }));
        }

        // --- sorok: panel-futások ---
        var runRows = [];
        for (var r = 0; r < panelRuns.length; r++) {
          var run = panelRuns[r] || {};
          var isOpen = openId === run.id;
          var output = jobsTail(run.output);
          runRows.push(jsx.jsx("div", {
            key: "run-" + String(r),
            style: { borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", padding: "7px 2px" },
            children: [
              jsx.jsx("div", {
                key: "row",
                style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", cursor: "pointer" },
                onClick: function () { setOpenId(isOpen ? null : (run.id === void 0 ? null : run.id)); },
                children: [
                  jsx.jsx("span", {
                    key: "dot",
                    title: run.alive === true ? t("jobsAlive") : t("jobsDone"),
                    style: { fontSize: "11px", color: run.alive === true ? "var(--dsw-alias-state-success-primary, #2a2)" : "var(--dsw-alias-label-tertiary, #888)" },
                    children: run.alive === true ? "\u25CF" : "\u25CB"
                  }),
                  jsx.jsx("span", { key: "label", style: { fontSize: "12px", flex: "1 1 180px", minWidth: "0px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, children: String(run.label || run.command || run.id || "?") }),
                  jsx.jsx("span", { key: "where", style: { fontSize: "11px", opacity: 0.6 }, children: String(run.workspace || "").split(/[\\/]/u).filter(function (part) { return part.length > 0; }).slice(-1)[0] || "" }),
                  jsx.jsx("span", { key: "status", style: { fontSize: "11px", opacity: 0.8 }, children: run.alive === true ? t("jobsAlive") : t("jobsDone") })
                ]
              }),
              isOpen
                ? jsx.jsx("pre", {
                    key: "out",
                    style: { margin: "6px 0 0 0", padding: "8px", maxHeight: "240px", overflow: "auto", fontSize: "11px", lineHeight: "15px", whiteSpace: "pre-wrap", background: "var(--dsw-alias-fill-l1, rgba(127,127,127,.10))", borderRadius: "6px" },
                    children: output.length > 0 ? output : t("jobsNoOutput")
                  })
                : null
            ]
          }));
        }

        return jsx.jsx("div", {
          style: { padding: "12px 16px", height: "100%", overflow: "auto", display: "flex", flexDirection: "column", gap: "10px" },
          children: [
            jsx.jsx("div", {
              key: "head",
              style: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap" },
              children: [
                jsx.jsx("strong", { key: "title", children: t("view.jobs") }),
                jsx.jsx("span", { key: "count", style: { fontSize: "12px", opacity: 0.7 }, children: t("jobsRunningCount", { count: liveJobs }) }),
                jsx.jsx("span", { key: "hint", style: { fontSize: "12px", opacity: 0.5 }, children: t("jobsTabHint") })
              ]
            }),
            error.length > 0
              ? jsx.jsx("div", { key: "err", style: { color: "var(--dsw-alias-state-error-primary, #d33)", fontSize: "12px" }, children: error })
              : null,
            jsx.jsx("div", { key: "sess-title", style: { fontSize: "12px", fontWeight: 600, opacity: 0.75 }, children: t("jobsSessionSection") }),
            jobRows.length === 0
              ? jsx.jsx("div", { key: "sess-empty", style: { opacity: 0.6, fontSize: "13px" }, children: t("jobsSessionEmpty") })
              : jsx.jsx("div", { key: "sess-rows", children: jobRows }),
            jsx.jsx("div", { key: "panel-title", style: { fontSize: "12px", fontWeight: 600, opacity: 0.75, marginTop: "6px" }, children: t("jobsPanelSection") }),
            runRows.length === 0
              ? jsx.jsx("div", { key: "panel-empty", style: { opacity: 0.6, fontSize: "13px" }, children: t("jobsPanelEmpty") })
              : jsx.jsx("div", { key: "panel-rows", children: runRows })
          ]
        });
      }

      // A korábbi, panel-futásokat mutató változat itt marad referenciának
      // (nem regisztráljuk); a helyét a JobsView2 vette át.
      // ------------------------------------------------- háttérmunkák fül (régi)
      //
      // (1) ÚJ NÉZET a Beszélgetés/Pálya fülsávban. A `conversation.view` slot
      //     hivatalos bővítési pontja: friss `id`-vel a meglévők MELLÉ kerül
      //     (`replaceRisk: none`), a `label` thunk, ezért a HU/EN váltást követi.
      // (2) A FELSŐ SOR jelzőjének elrejtése: a core `job-list` bejegyzését
      //     UGYANAZZAL az id-vel regisztráljuk felül egy üres komponenssel
      //     (a slot-dokumentáció szerint az azonos id „abba a cellába" tesz, és
      //     lecseréli a gyári elemet). Így nincs CSS-hack, és nem törik el, ha a
      //     core osztálynevei változnak.
      safeRun("jobs view inject", function () {
        var tJobs = ctx.locale.bind(NS);
        ctx.slots.inject("conversation.view", function () {
          return ctx.slots.register({
            name: "conversation.view",
            id: "uix-jobs",
            order: 20,
            locale: NS,
            label: function () { return tJobs("view.jobs"); },
            inject: function () { return { t: tJobs }; }
          }, JobsView2);
        });
      });

      // A FELSŐ SOR gyári „N background jobs running" jelzőjének elrejtése.
      //
      // HELYES MÓD (MÉRVE, 2026-11-16 09:08): az azonos id-jű, AZONOS
      // prioritású újraregisztrálás NEM cserél, hanem DOB:
      //   "list slot \"conversation.session.header.actions\" already has an
      //    entry with id \"job-list\" at priority 0 … register at a different
      //    priority to shadow it (lowest renders)"
      // Ezért a gyári bejegyzést (priority 0) egy ALACSONYABB prioritású
      // bejegyzéssel árnyékoljuk: a legalacsonyabb prioritás renderel.
      safeRun("hide core job chip", function () {
        ctx.slots.inject("conversation.session.header.actions", function () {
          return ctx.slots.register({
            name: "conversation.session.header.actions",
            id: "job-list",
            priority: -100,
            order: 20,
            locale: NS
          }, function HiddenJobChip() { return null; });
        });
      });

      // Ask for the host's working directory ONCE, at boot, instead of leaving it
      // to the first terminal panel: the last-resort fallback has to be in hand
      // before a panel renders, otherwise that panel resolves its workspace to
      // nothing and every directory-dependent control starts disabled.
      ctx.effect(function () {
        var alive = true;
        loadHostWorkspace().then(function (value) {
          if (alive && value) reportToHost("host workspace", String(value));
        });
        return function () { alive = false; };
      }, "ui-extras: host workspace");

      ctx.effect(function () {
        return startConnectionWatchdog();
      }, "ui-extras: connection watchdog");

      // ------------------------------------------------------ terminal presence
      //
      // The tab body records "the reader wants a terminal here". This block is the
      // other half: put the tab back on screen when a NEW SESSION takes it away,
      // and at page load when the previous page — or the last run of the app — left
      // it open.
      //
      // One bounded attempt per event is the whole mechanism:
      //   * a 0.8-second loop compares the CURRENT session ('list.current', the
      //     documented field) and acts only when it CHANGES, so nothing runs while
      //     the reader works inside one session;
      //   * 'openTab' is called at most eight times, half a second apart, because a
      //     switch briefly has no sidebar seat and the framework answers "no session
      //     surface is mounted". That answer is the expected first reply, not a
      //     failure;
      //   * the outcome is VERIFIED on the DOM (the tab body renders a
      //     'data-dsh-ui-extras=terminals' node), never assumed.
      //
      // What this replaced: the earlier build watched the sidebar's DOM subtree for
      // mutations, so every line of terminal output "restarted the cycle", reset the
      // attempt budget and reset the timer before its first tick — thousands of
      // lines a minute in state\ui-extras-client.log, and not one re-opened tab. It
      // also polled the layout endpoint every 3 seconds to ask the same question.
      var TERMINAL_RESTORE_TRIES = 8;
      var terminalWatcher = { session: null, timer: null };

      /** The workspace this page's terminal intent belongs to. */
      function terminalWorkspace() {
        return pickSessionWorkspace(ctx.sessions) || selectedWorkspaceOf(ctx.workspaces) || hostWorkspace;
      }

      /** One short state line, so the next diagnosis needs no guesswork. */
      function reportPanelState(tag) {
        try {
          var columnWidth = rightbarColumnWidth();
          reportToHost("terminal state (" + tag + ")",
            "panel=" + String(terminalPanelPresent()) +
            " expanded=" + String(rightbarExpanded()) +
            " railWanted=" + String(terminalIntent.rail) +
            " want=" + String(terminalIntent.want) +
            " known=" + String(terminalIntent.known) +
            " col=" + String(Math.round(columnWidth || 0)) +
            " session=" + String(sessionIdOf(ctx.sessions)));
        } catch (error) { }
      }

      /** Put the tab back the way the reader left the column. */
      function settleTerminalTab(reason) {
        // 'openTab' reveals the column; a reader who kept it on its rail gets the
        // rail back — and only a DEMONSTRABLY expanded column is toggled, because
        // toggleExpanded flips rather than sets.
        var railed = false;
        if (terminalIntent.rail === true) {
          try {
            if (typeof ctx.sidebarRight.isExpanded === "function" && ctx.sidebarRight.isExpanded() === true) {
              ctx.sidebarRight.toggleExpanded();
              railed = true;
            }
          } catch (error) { }
        }
        reportToHost("terminal restore", reason + ": re-opened" + (railed ? " (column back on its rail)" : ""));
        // The framework starts every session's column at its own default width, so
        // the width the reader chose is asked for again — the helper itself stops
        // as soon as the column measures what was wanted.
        applyRememberedWidth(terminalWorkspace(), 12);
      }

      /**
       * Open the terminal tab, then verify it — then try again, at most maxTries times.
       *
       * The retry exists for exactly one reason: right after a session switch the new
       * seat has not published its binding yet, so the framework answers "no session
       * surface is mounted". That answer is expected, not a failure.
       *
       * The WAIT is done by watching for the column, not by a blind timer: a blind
       * 500 ms retry was measured re-opening a tab the reader had just closed, because
       * it landed after their click. Waiting for 'data-sidebar-right-panel' first, and
       * polling every 150 ms, keeps that window as short as the framework allows — and
       * one call is enough in practice, so the budget below is only a safety net.
       */
      function ensureTerminalTab(reason, attempt, maxTries, gapMs) {
        if (terminalPanelPresent()) {
          settleTerminalTab(reason);
          return;
        }
        if (!ctx.sidebarRight || typeof ctx.sidebarRight.openTab !== "function") {
          reportToHost("terminal restore", reason + ": the sidebarRight service is unavailable");
          return;
        }
        var budget = maxTries || TERMINAL_RESTORE_TRIES;
        var gap = typeof gapMs === "number" ? gapMs : 150;
        // The column renders a moment before its binding exists; opening into a
        // column that is not there yet is a guaranteed throw.
        if (rightbarExpanded() === null) {
          if (attempt >= budget) {
            reportToHost("terminal restore", reason + ": gave up after " + String(attempt) + " tries (no column)");
            reportPanelState("gave up");
            return;
          }
          setTimeout(function () { ensureTerminalTab(reason, attempt + 1, budget, gap); }, gap);
          return;
        }
        // A restore megnyitja a sávot; ebben az ablakban a body mount ne írja
        // felül a betöltött vasúti állapotot (lásd rememberTerminalIntent).
        terminalRestoreUntil = Date.now() + 2500;
        var answer = "ok";
        try {
          ctx.sidebarRight.openTab(TERMINAL_KIND);
        } catch (error) {
          answer = String(error && error.message ? error.message : error);
        }
        // The two transient answers are the new session's seat not being there YET.
        var transient = answer.indexOf("no session surface is mounted") >= 0 ||
          answer.indexOf("no tab type is registered") >= 0;
        if (answer !== "ok" && !transient) {
          reportToHost("terminal restore", reason + ": " + answer);
          return;
        }
        setTimeout(function () {
          if (terminalPanelPresent()) {
            settleTerminalTab(reason);
            return;
          }
          if (attempt >= budget) {
            reportToHost("terminal restore", reason + ": gave up after " + String(attempt) + " tries" +
              (answer !== "ok" ? " (" + answer + ")" : ""));
            reportPanelState("gave up");
            return;
          }
          ensureTerminalTab(reason, attempt + 1, budget, gap);
        }, transient ? gap : 350);
      }

      /**
       * The whole watcher: one comparison per tick, work only on a session change.
       *
       * 'list.current' comes from the in-memory snapshot, so a tick costs nothing
       * and the network is touched only when a switch actually happened.
       */
      function watchTerminalPresence() {
        var session = sessionIdOf(ctx.sessions);
        if (session === null || session === terminalWatcher.session) return;
        var first = terminalWatcher.session === null;
        terminalWatcher.session = session;
        if (first) {
          // Boot: no body has mounted yet, so the persisted intent decides. The
          // workspace is resolved the way the PANEL resolves it (the Session's own
          // cwd first) — resolving it the other way round restored a terminal of
          // project B against the host's own directory.
          if (terminalIntent.known) {
            reportPanelState("boot");
            if (terminalIntent.want) ensureTerminalTab("boot restore", 1, 40);
            return;
          }
          loadTerminalIntent(terminalWorkspace()).then(function () {
            reportPanelState("boot");
            if (terminalIntent.want) ensureTerminalTab("boot restore", 1, 40);
          });
          return;
        }
        // A SESSION SWITCH — a new workflow. The terminal of the previous session
        // lives in that session's column; this one never had it.
        if (!terminalIntent.want) {
          reportToHost("terminal restore", "session switch: nothing to re-open");
          return;
        }
        ensureTerminalTab("re-open after the session switch", 1);
      }

      terminalWatcher.timer = setInterval(watchTerminalPresence, 800);
      ctx.effect(function () {
        // The first tick is not waited for: a page that reloaded WITH a session
        // already selected should not spend a second with an empty column.
        watchTerminalPresence();
        return function () { clearInterval(terminalWatcher.timer); };
      }, "ui-extras: terminal presence watcher");

      ctx.effect(function () {
        // Kilépéskor MENTJÜK, mi volt a képernyőn — ez lesz a következő indítás
        // visszaállítási döntése (panelek szerint).
        var onLeaving = function () {
          pageGoingAway = true;
          writePaneSnapshot(terminalPanelPresent());
          var expanded = rightbarExpanded();
          if (expanded === true || expanded === false) {
            writePaneRailSnapshot(expanded === false);
          }
        };
        window.addEventListener("pagehide", onLeaving);
        window.addEventListener("beforeunload", onLeaving);
        return function () {
          window.removeEventListener("pagehide", onLeaving);
          window.removeEventListener("beforeunload", onLeaving);
        };
      }, "ui-extras: terminal page-hide marker");

      // Pane-szintű pillanatkép fenntartása: 3 másodpercenként, de csak
      // változáskor, és csak a boot-döntés után (az első 8 másodpercben a
      // visszaállítás fut, ilyenkor a terminál még jogosan nincs a képernyőn).
      // Erre azért van szükség a pagehide mellett, mert egy összeomlás vagy
      // kényszerített leállás nem feltétlenül küld lap-elhagyás eseményt.
      ctx.effect(function () {
        var armed = false;
        var last = null;
        var lastRail = null;
        var armTimer = setTimeout(function () { armed = true; }, 8000);
        var timer = setInterval(function () {
          if (!armed) return;
          var present = terminalPanelPresent();
          var expanded = rightbarExpanded();
          var rail = (expanded === true || expanded === false) ? (expanded === false) : null;
          if (present === last && rail === lastRail) return;
          last = present;
          lastRail = rail;
          writePaneSnapshot(present);
          if (rail !== null) writePaneRailSnapshot(rail);
        }, 3000);
        return function () { clearTimeout(armTimer); clearInterval(timer); };
      }, "ui-extras: terminal exit snapshot");

      // The one-off key an earlier build used; the intent lives in the layout
      // document now, so a stale marker would only mislead the next diagnosis.
      try { window.localStorage.removeItem("dsh.ui-extras.term.opened"); } catch (error) { }

      // What the resize handle looks like, once: a missing handle belongs in the log
      // instead of only in a width that quietly failed to come back.
      setTimeout(function () {
        reportPanelState("page load");
        probeHandleOnce();
      }, 2500);

      // Clear the layout keys this plugin once let cover the interface; the
      // restore above no longer writes into browser storage, so it is safe.
      safeRun("storage cleanup", cleanupPanelStorage);

      // Hungarian is not in the shipped catalog (the selector offers Chinese and
      // English only), so it is contributed as a selectable language with
      // English as its fallback chain.
      try {
        ctx.locale.addLanguage({ id: "hu", label: "Magyar", fallback: "en" });
      } catch (error) {
        // Already registered (a second load or HMR) — not a failure.
        console.info("[dsh-ui-extras] Hungarian language already present");
      }

      // One language-pack namespace registered per entry: `register` throws for a
      // (namespace, language) pair that already has an owner, and a throw inside
      // a boot effect would cost the whole plugin — so each namespace is
      // registered independently and a collision is reported, never fatal.
      var packReport = {};
      ctx.effect(function () {
        var disposers = [];
        var packs = { common: commonHu };
        Object.keys(packHu).forEach(function (ns) { packs[ns] = packHu[ns]; });
        Object.keys(packs).forEach(function (ns) {
          try {
            disposers.push(ctx.locale.register(ns, "hu", packs[ns]));
            packReport[ns] = Object.keys(packs[ns]).length;
          } catch (error) {
            packReport[ns] = "FAILED: " + String(error && error.message ? error.message : error);
          }
        });
        // The host plugin keeps this through /ui-extras/i18n and reports it as a
        // normal deploy check, so "did the language pack load?" never needs a
        // browser console.
        //
        // The report is sent on EVERY page load, unconditionally: the earlier
        // `?dsh-ui-extras-probe=1` gate silently never fired, because the shell
        // is free to clean the address bar before this bundle runs — the check
        // then answered "no report yet" forever. One small POST per load is
        // cheaper than a diagnostic that lies.
        try {
          window.__dshUiExtrasI18n = packReport;
        } catch (error) { }
        console.info("[dsh-ui-extras] Hungarian language pack:", JSON.stringify(packReport));
        try {
          var snapshot = ctx.locale.getLocale();
          fetch("/ui-extras/i18n", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              active: snapshot ? snapshot.active : null,
              locales: snapshot && snapshot.locales ? snapshot.locales.map(function (l) { return l.id; }) : [],
              namespaces: packReport,
              bundled: Object.keys(packs).map(function (ns) { return ns + ":" + Object.keys(packs[ns]).length; })
            })
          }).then(function () {
            console.info("[dsh-ui-extras] language-pack report sent");
            // A probe parameter in the address bar is stale once the report is
            // out; it is removed so a shared URL does not carry it.
            try {
              if (new URLSearchParams(__dshUiExtrasSearchAtLoad).get("dsh-ui-extras-probe") === "1") {
                var clean = new URL(location.href);
                clean.searchParams.delete("dsh-ui-extras-probe");
                history.replaceState(null, "", clean.pathname + clean.search + clean.hash);
              }
            } catch (error) { }
          }).catch(function (error) {
            console.warn("[dsh-ui-extras] language-pack report failed:", error);
          });
        } catch (error) { }
        return function () {
          disposers.forEach(function (dispose) { try { dispose(); } catch (error) { } });
        };
      }, "ui-extras: hungarian language pack");

      safeRun("composer.dock inject", function () {
        ctx.slots.inject("conversation.composer.dock", function () {
          return ctx.slots.register({
            name: "conversation.composer.dock",
            id: "ui-extras-stats",
            locale: NS
          }, StatsBar);
        });
      });

      // ------------------------------------------------- approval card takeover
      //
      // The composer chain elects the first entry whose `select` returns
      // non-null, in ascending priority order. The built-in approval panel sits
      // at priority 1 and the question composer at 0, so registering at 0 puts
      // this card ahead of the built-in one for approval interactions while
      // leaving every other pending interaction (a question, a plan review)
      // untouched: the selectors are disjoint.
      //
      // The card renders the whole prompt — headline, access type, reason and
      // the command — because it REPLACES the built-in panel rather than sitting
      // beside it: a chain cell has exactly one winner.
      safeRun("approval card inject", function () {
        installApprovalStyles();
        ctx.slots.inject("conversation.composer", function () {
          return ctx.slots.register({
            name: "conversation.composer",
            priority: 0,
            locale: NS,
            inject: function () {
              return { locale: ctx.locale };
            },
            select: function (owner) {
              var pending = owner ? owner.pendingInteraction : null;
              if (pending === null || pending === undefined) return null;
              // The pending interaction's domain discriminator is the only
              // stable identity every kind shares; ui-approval's own class is
              // not addressable from here.
              return pending.kind === "approval" ? pending : null;
            }
          }, ApprovalCard);
        });
      });

      // The theme preference must reach the HOST settings: the theme service
      // re-adopts the stored host value on every settings change, so a purely
      // local setPreference() is overwritten and the toggle looks dead. Binding
      // the theme settings namespace gives a durable store whose update() writes
      // through to the host. If the namespace is not bindable in this build, the
      // button still flips the live theme locally.
      var themeStore = null;
      try {
        if (ctx.settingsScope && typeof ctx.settingsScope.bind === "function") {
          themeStore = ctx.settingsScope.bind({ namespace: "ui-theme" });
        }
      } catch (error) {
        console.info("[dsh-ui-extras] theme settings store unavailable, using local preference only");
      }

      // A HOST oldja fel a gépspecifikus útvonalakat (dsh CLI, deploy szkript).
      //
      // MIÉRT NINCS ITT BEÉGETVE: korábban a fejlesztő gépének abszolút útjai
      // álltak itt (`C:\Szerver\...`, `C:\Users\<felhasználó>\AppData\...`), ami
      // más gépen hibás volt, és a felhasználónevet is kiszivárogtatta egy
      // nyilvános repóban. A host a futó dsh CLI saját útját ismeri
      // (`process.argv[1]`), a deploy szkriptet pedig a repó gyökeréhez képest.
      // Üres értéket adunk át, és a host tölti ki.
      var deployScript = "";
      var dshBin = "";
      var restartScript = "";

      safeRun("corner controls inject", function () {
        ctx.slots.inject("conversation.session.header.utilities", function () {
          return ctx.slots.register({
            name: "conversation.session.header.utilities",
            id: "ui-extras-corner",
            locale: NS,
            inject: function () {
              return { locale: ctx.locale, theme: ctx.theme, sessions: ctx.sessions, workspaces: ctx.workspaces, themeStore: themeStore, deployScript: deployScript, restartScript: restartScript, dshBin: dshBin, sidebarRight: ctx.sidebarRight };
            }
          }, CornerControls);
        });
      });

      // ------------------------------------------------------- hero-era copies
      //
      // A brand-new session hides the header and drops the composer dock, so the
      // controls and the statistics row used to appear only after the first
      // message. `conversation.input.dock` is the one full-width seat above the
      // composer card that exists in BOTH phases, so both views are registered
      // there a second time with `heroVariant` — and both hide themselves as
      // soon as the session turns active, which keeps exactly one copy on screen.
      safeRun("hero-era inject", function () {
        var heroControlsProps = function () {
          return { locale: ctx.locale, theme: ctx.theme, sessions: ctx.sessions, workspaces: ctx.workspaces, themeStore: themeStore, deployScript: deployScript, restartScript: restartScript, dshBin: dshBin, sidebarRight: ctx.sidebarRight, heroVariant: true };
        };
        ctx.slots.inject("conversation.input.dock", function () {
          return [
            ctx.slots.register({
              name: "conversation.input.dock",
              id: "ui-extras-hero-controls",
              order: 40,
              locale: NS,
              inject: heroControlsProps
            }, CornerControls),
            ctx.slots.register({
              name: "conversation.input.dock",
              id: "ui-extras-hero-stats",
              order: 41,
              locale: NS,
              inject: function () { return { heroVariant: true }; }
            }, StatsBar)
          ];
        });
      });

      // ---------------------------------------------------------- terminal tab
      // The terminals are a tab TYPE in the right sidebar, exactly like the files
      // panel: registered statically here, its body registered under the same
      // id in the keyed body slot. `sidebarRight.openTab(kind)` — the ▶ corner
      // button — is what puts it on screen.
      safeRun("terminal tab type", function () {
        if (!ctx.sidebarRightTabs || typeof ctx.sidebarRightTabs.register !== "function") {
          reportToHost("init failed", "sidebarRightTabs service unavailable; terminals stay in the overlay");
          return;
        }
        var boundTranslate = ctx.locale.bind(NS);
        ctx.effect(function () {
          return ctx.sidebarRightTabs.register(terminalDefinition(boundTranslate));
        }, "ui-extras: terminal tab type");

        ctx.effect(function () {
          return ctx.slots.inject("sidebar.right.pane.tab", function () {
            return ctx.slots.register({
              name: "sidebar.right.pane.tab",
              key: TERMINAL_ID,
              locale: NS,
              inject: function () {
                // Sessions and workspaces come from the plugin context, not from
                // the tab props: a tab body is mounted by the sidebar and carries
                // no session id, so the workspace has to be resolved elsewhere.
                //
                // `hostWorkspaceOf` is a GETTER on purpose: this callback runs once,
                // when the tab type is registered, and the host's answer to
                // `/ui-extras/workspace` usually arrives after it — a captured null
                // then disabled the last-resort fallback for the life of the page.
                return { sessions: ctx.sessions, workspaces: ctx.workspaces, hostWorkspaceOf: hostWorkspaceOf };
              }
            }, function TerminalTabBody(bodyProps) {
              // Read through the getter on EVERY render, so a late host answer (or
              // a session switch) is picked up by the panel below.
              var hostNow = typeof bodyProps.hostWorkspaceOf === "function"
                ? bodyProps.hostWorkspaceOf()
                : null;
              return jsx.jsx(CmdPanel, {
                t: bodyProps.t,
                workspace: resolveWorkspace(bodyProps.sessions, null, bodyProps.workspaces, hostNow),
                docked: true
              });
            });
          });
        }, "ui-extras: terminal tab body");

        // The chip has no separate registration: the registry's `title(address)`
        // text captured at open time is what the chip shows.
      });

      // A beépített sor elrejtése: így egyetlen, bővített statisztika-sor van.
      safeRun("builtin stats hiding", function () {
        var style = document.createElement("style");
        style.setAttribute("data-dsh-ui-extras", "hide-builtin-stats");
        style.textContent = "[data-composer-stats]{display:none !important}";
        document.head.appendChild(style);
      });

      // Auto-modell Elő címkéje PANELENKÉNT (a panel a saját sessionje id-ját küldi).
      /**
     * 2026-11-17: „az elküldött üzenet eltűnik, és csak később jelenik meg"
     * (felhasználói panasz, kétszer). A host-oldali válaszidő mérve 2–3 ms,
     * tehát a késés vagy a kliens festése, vagy a host esemény-szállítása.
     * EZ A SZONDA MÉRI: az Enter/submit pillanatától addig, amíg a beírt szöveg
     * a felületen (a composerben KÍVÜL) megjelenik. Az eredmény a
     * state\ui-extras-client.log-ba kerül `probe: composer->visible N ms`
     * formában. A ciklus kötött (max 200 × 150 ms = 30 s, AGENTS §1.7).
     */
    function installComposerProbe() {
      if (window.__dshComposerProbe) return;
      window.__dshComposerProbe = true;

      function composerText() {
        var el = document.activeElement;
        if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) {
          return String(el.value != null ? el.value : (el.textContent || "")).trim();
        }
        return "";
      }

      function watch(sent, t0) {
        var tries = 0;
        var timer = setInterval(function () {
          tries += 1;
          try {
            var body = document.body ? String(document.body.innerText || "") : "";
            // Ha a szöveg MÉG a composerben van, nem indult el a küldés.
            if (composerText() !== sent && body.indexOf(sent) >= 0) {
              clearInterval(timer);
              // 2026-11-17: az is számít, HOL találta meg — az oldalsáv
              // előnézete és a beszélgetés-sáv is tartalmazhatja ugyanazt a
              // szöveget, és a kettő késése más.
              var at = body.indexOf(sent);
              var where = body.substring(Math.max(0, at - 40), at).replace(/\s+/g, " ");
              reportToHost("probe", "composer->visible " + (Date.now() - t0) + " ms | @" + where);
              // 2026-11-17: a felhasználó „eltűnik és később jön vissza"-t ír,
              // a mérés viszont 234 ms-ot ad — vagyis a szöveg megjelenik, majd
              // ELTŰNHET (fázisváltás újrarenderelése), és később visszajön. Ezt
              // az UTÓLAGOS eltűnést méri tovább, 10 s-ig (kötött ciklus, §1.7).
              var outAt = 0;
              var ticks = 0;
              var again = setInterval(function () {
                ticks += 1;
                try {
                  var text2 = String(document.body ? document.body.innerText || "" : "");
                  var present = text2.indexOf(sent) >= 0;
                  if (!present && outAt === 0) {
                    outAt = Date.now();
                  } else if (present && outAt !== 0) {
                    reportToHost("probe", "reappear after " + (Date.now() - outAt) + " ms hidden");
                    outAt = 0;
                  }
                  if (ticks > 66) clearInterval(again);
                } catch (error) {
                  clearInterval(again);
                }
              }, 150);
              return;
            }
            if (tries > 200) {
              clearInterval(timer);
              reportToHost("probe", "composer->visible TIMEOUT (>30000 ms)");
            }
          } catch (error) {
            clearInterval(timer);
          }
        }, 150);
      }

      /**
       * 2026-11-17: MÉRVE (16:39) az üzenet 412 ms alatt megjelenik a
       * beszélgetés-sávban, tehát az adat nem késik. A felhasználói panasz
       * („eltűnik és csak később jelenik meg") így nagy valószínűséggel a
       * GÖRGETÉS: a beszélgetés nézete nem az új üzenetnél áll, és csak a
       * válasz indulásakor ugrik oda. Ez a blokk: (a) megméri, hogy a
       * beszélgetés-görgető az alján van-e a beküldés pillanatában, (b) a
       * gépelés/beküldés után kötött ideig az alján tartja (§1.7: max 12 × 150 ms).
       */
      function scrollKeeper() {
        var t0 = Date.now();
        var tries = 0;
        var reported = false;
        var timer = setInterval(function () {
          tries += 1;
          try {
            // A composer őse a görgethető beszélgetés-tároló.
            var el = document.activeElement;
            var box = null;
            while (el && el !== document.body) {
              if (el.scrollHeight > el.clientHeight + 8 && el.clientHeight > 80) { box = el; break; }
              el = el.parentElement;
            }
            if (!box) {
              if (tries > 12) clearInterval(timer);
              return;
            }
            var delta = box.scrollHeight - box.clientHeight - box.scrollTop;
            if (!reported) {
              reported = true;
              reportToHost("probe", "scroll at submit: " + Math.round(delta) + " px from bottom");
            }
            if (delta > 4) box.scrollTop = box.scrollHeight;
            if (tries > 12) clearInterval(timer);
          } catch (error) {
            clearInterval(timer);
          }
        }, 150);
        return t0;
      }

      function start(how) {
        var text = composerText();
        if (text.length < 8) return;
        reportToHost("probe", "submit (" + how + ") len=" + text.length + " phase=" + String(readConversationPhase()));
        scrollKeeper();
        watch(text, Date.now());
      }

      document.addEventListener("keydown", function (e) {
        if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey) return;
        start("enter");
      }, true);
      document.addEventListener("submit", function () { start("form"); }, true);
    }

    safeRun("auto live target overlay", function () { startAutoTargetOverlay(ctx); });
    safeRun("composer probe", installComposerProbe);
    }
    var inject = ["slots", "locale", "theme", "sessions", "workspaces", "settingsScope", "sidebarRightTabs", "sidebarRight"];

    exports.StatsBar = StatsBar;
    exports.CornerControls = CornerControls;
    exports.ApprovalCard = ApprovalCard;
    exports.PermissionsPanel = PermissionsPanel;
    // A Git panelt a teszt (plugins\dsh-ui-extras\test) rendereli, hogy egy
    // scope-hiba (pl. „ftpProfile is not defined") már a panel betöltése ELŐTT
    // kiderüljön — MÉRT HIBA 2026-11-16, a panel elszállt.
    exports.GitPanel = GitPanel;
    exports.repositoryRoleView = repositoryRoleView;
    exports.ftpDeploySummary = ftpDeploySummary;
    // The locale readers are exported so tools/check-plugin.mjs can pin them
    // against the real `getLocale()` snapshot shape: reading a snapshot as a
    // plain id is what made the language button start on the wrong branch.
    exports.activeLocaleId = activeLocaleId;
    exports.isHungarianLocaleId = isHungarianLocaleId;
    // Same reason: the phase readers decide which copy of a view is on screen,
    // and they must never confuse the composer's own `data-phase` with the
    // conversation's.
    exports.readConversationPhase = readConversationPhase;
    exports.phaseServesView = phaseServesView;
    // Exported so tools/check-plugin.mjs can prove the holiday calendar here has
    // not drifted from the host half's — that table is duplicated by necessity
    // (the pill is computed in the browser) and duplication without a check is
    // how two copies of a rule start disagreeing.
    exports.CHINESE_HOLIDAYS = CHINESE_HOLIDAYS;
    exports.isChineseHoliday = isChineseHoliday;
    exports.isPeakRate = isPeakRate;
    exports.nextSwitch = nextSwitch;
    exports.peakWindowsLocalText = peakWindowsLocalText;
    exports.apply = apply;
    exports.inject = inject;
    // A munkamenet-emlékezet (2026-11-18) külön exporton, hogy a teszt a teljes
    // `apply` (slot- és szótár-regisztrációk) nélkül tudja hajtani: a
    // visszaállítás szabálya (üres sessiont soha nem mentünk, archívumot nem
    // nyitunk, kötött számú próba) önmagában is tesztelhető.
    exports.__sessionMemory = {
      key: SESSION_MEMORY_KEY,
      delays: SESSION_MEMORY_DELAYS,
      maxOpen: SESSION_MEMORY_MAX_OPEN,
      read: readSessionMemory,
      write: writeSessionMemory,
      install: installSessionMemory
    };
    // Exported so tools/check-plugin.mjs can pin the workspace resolution: the
    // terminal ran "npm run dev" in the Harness's own directory because a panel
    // fell back to the host cwd while a session with its own cwd was selected.
    // That ordering is a rule, and a rule without a test drifts.
    exports.resolveWorkspace = resolveWorkspace;
    exports.pickSessionWorkspace = pickSessionWorkspace;
    // Exported so tools/check-plugin.mjs can pin the FOOTER FIGURE: the pill
    // showed the topped-up balance alone, while the DeepSeek API (and the web
    // console) report the total INCLUDING the granted credit. A wrong figure in
    // the footer looks like a wrong balance, so the rule gets a test.
    exports.balanceFigures = balanceFigures;
    // A bruttó (áfás) ár modul-szintű primitívjei — a `tools/check-plugin.mjs`
    // ezekkel bizonyítja, hogy a lábléc nem szoroz kétszer, és hogy a
    // delegálási megtakarítás is bruttó.
    exports.grossFromModels = grossFromModels;
    exports.grossRateOfModelName = grossRateOfModelName;
    exports.GROSS_FALLBACK = GROSS_FALLBACK;
    exports.formatMoney = formatMoney;
    // A composer modellfészke (szolgáltató → modell) — a sorokat TISZTA
    // függvény adja, ezért a viselkedés böngésző nélkül tesztelhető.
    exports.ModelSeat = ModelSeat;
    exports.seatGroups = seatGroups;
    exports.seatCurrent = seatCurrent;
    exports.seatPaneRows = seatPaneRows;
    return module.exports;
  }
});

















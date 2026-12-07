using System;
using System.Globalization;
using System.IO;
using System.Text;

/// <summary>
/// A Harness indításának öngyógyító őre.
///
/// MIÉRT KELL (2026-12-01, mért eset): a `~\.dsh\profiles\web\cordis.patch.yml`
/// egyetlen rossz sora (a `permission` presets a sandbox nélküli `pwsh-local`
/// fölé mountolva) a bootot a token-URL ELŐTT megölte. A tálca 40 másodpercenként
/// újraindította, minden kör ugyanabba futott, és a felhasználó órákig nem tudta
/// életre kelteni a Harness-t — kézi VS Code-os szerkesztéssel sem, mert a hibás
/// patch minden indításnál újra betöltődött. Ugyanekkor egy elavult
/// `.credentials.yaml.lock` is blokkolta a bootot.
///
/// Ez az osztály a tálca felügyeleti ciklusában dönt, és a következő garanciákat
/// adja (a futó Harness-t NEM érinti, csak a következő indításokat):
///
///  1. **Visszalépés** — sikertelen boot után növekvő várakozás (15/30/60/120/300 s),
///     nem 40 másodperces lavina (AGENTS.md 1.7).
///  2. **Utolsó jól induló patch** — minden sikeres bootkor (token megérkezésekor)
///     elmenti a `cordis.patch.yml`-t `state\harness-patch.good.yml` néven. Az első
///     sikertelen boot után ezt AUTOMATIKUSAN visszaállítja; a hibás változat
///     `cordis.patch.yml.failed-<időbélyeg>` néven megmarad (semmi nem vész el).
///  3. **Biztonságos mód** — ha a visszaállítás után sem indul el, a patch-et
///     félreteszi (`cordis.patch.yml.safe-<időbélyeg>`), és a Harness az alap
///     profillal indul. Ez a garancia arra, hogy a munka SOHA ne váljon
///     lehetetlenné: a felület megnyílik, legfeljebb a saját pluginok nélkül.
///  4. **Áramköri megszakító** — 5 sikertelen indítás után 10 percre leáll a
///     próbálkozás, és `state\harness-boot-failed.json` + értesítés mondja ki a
///     tényt (nem néma hurok).
///  5. **Napló** — `state\harness-boot.jsonl`: minden indítás, token, kilépés,
///     eszkaláció és feladás egy sorban, hogy a következő hibát ne kelljen
///     találgatni.
///
/// A döntések tiszták és tesztelhetők (`tools\test-boot-guard.ps1`): a várakozás,
/// az eszkalációs szintek és a fájlműveletek nem függnek a tálcától.
/// </summary>
internal sealed class HarnessBootGuard
{
    private readonly string _stateDir;
    private readonly string _patchPath;
    private readonly Action<string> _log;
    private readonly object _gate = new object();

    // ── hangolás (a teszt felülírhatja) ────────────────────────────────────
    internal int MaxAttempts = 5;
    internal int[] BackoffSeconds = { 15, 30, 60, 120, 300 };
    internal int CircuitMinutes = 10;
    internal Func<DateTime> Clock = () => DateTime.UtcNow;

    // ── állapot ────────────────────────────────────────────────────────────
    private int _attempt;                       // egymást követő indítás token nélkül
    private int _lastPid;
    private DateTime _lastStartUtc = DateTime.MinValue;
    private bool _lastTokenSeen;
    private bool _lastExited;                   // az utolsó indításunk elhalt (nem normál leállítás)
    private bool _safeMode;                     // az utolsó indítás patch nélkül (safe mode) történt
    private DateTime _nextStartUtc = DateTime.MinValue;
    private DateTime _circuitUntilUtc = DateTime.MinValue;
    private string _lastFailure = string.Empty;
    private string _notice;

    public HarnessBootGuard(string stateDir, string patchPath, Action<string> log)
    {
        if (string.IsNullOrEmpty(stateDir)) throw new ArgumentException("stateDir", "stateDir");
        if (string.IsNullOrEmpty(patchPath)) throw new ArgumentException("patchPath", "patchPath");
        _stateDir = stateDir;
        _patchPath = patchPath;
        _log = log ?? (m => { });
    }

    public string PatchPath { get { return _patchPath; } }
    public string JournalPath { get { return Path.Combine(_stateDir, "harness-boot.jsonl"); } }
    public string GoodPath { get { return Path.Combine(_stateDir, "harness-patch.good.yml"); } }
    public string FailedPath { get { return Path.Combine(_stateDir, "harness-boot-failed.json"); } }
    public string SafeModePath { get { return Path.Combine(_stateDir, "harness-safe-mode.json"); } }

    /// <summary>Hány indítás ment el token nélkül az utolsó sikeres boot óta.</summary>
    public int Attempt { get { lock (_gate) { return _attempt; } } }

    /// <summary>Az utolsó indítás biztonságos módban történt-e.</summary>
    public bool SafeModeActive { get { lock (_gate) { return _safeMode; } } }

    /// <summary>Az utolsó hiba szövege (a naplózáshoz).</summary>
    public string LastFailure { get { lock (_gate) { return _lastFailure; } } }

    /// <summary>
    /// Igaz, ha az általunk indított Harness token nélkül kilépett. Ilyenkor a
    /// tálca a friss `harness.pid` ellenére is indíthat (a pid-fájl a halott
    /// folyamaté, nem egy éppen bootolóé).
    /// </summary>
    public bool JustExitedWithoutToken
    {
        get { lock (_gate) { return _lastPid != 0 && _lastExited && !_lastTokenSeen; } }
    }

    /// <summary>
    /// Az első indításkor, illetve a tálca újraindulásakor (amikor egy futó,
    /// egészséges Harness-t találunk) elmenti a jelenlegi patch-et "jó"
    /// változatként, ha még nincs ilyen. Nem ír felül meglévő mentést.
    /// </summary>
    public void SeedGoodIfMissing()
    {
        lock (_gate)
        {
            try
            {
                if (File.Exists(GoodPath)) return;
                if (!File.Exists(_patchPath)) return;
                CopyAtomic(_patchPath, GoodPath);
                Journal("seed-good", null);
                Log("boot-őr: a jelenlegi (működő) patch elmentve: " + Path.GetFileName(GoodPath));
            }
            catch (Exception ex) { Log("boot-őr: seed-good hiba: " + ex.Message); }
        }
    }

    /// <summary>
    /// Eldönti, hogy indulhat-e most újabb Harness-példány, és ha kell,
    /// elvégzi az eszkalációt (jó patch visszaállítása / biztonságos mód).
    /// Várakozás vagy feladás esetén `false`, és az `indok` a naplózható ok.
    /// </summary>
    public bool ShouldStart(out string reason)
    {
        lock (_gate)
        {
            reason = string.Empty;
            DateTime now = Clock();

            if (_circuitUntilUtc != DateTime.MinValue)
            {
                if (now < _circuitUntilUtc)
                {
                    reason = "boot-őr: áramköri megszakító — a következő próba "
                        + Math.Max(0, (int)Math.Ceiling((_circuitUntilUtc - now).TotalSeconds))
                        + " s múlva (" + Path.GetFileName(FailedPath) + ")";
                    return false;
                }
                _circuitUntilUtc = DateTime.MinValue;
                _attempt = 0;
                Journal("circuit-cleared", null);
            }

            if (_attempt >= MaxAttempts)
            {
                EnterCircuit(now);
                reason = "boot-őr: " + MaxAttempts + " sikertelen indítás — a további próbák "
                    + CircuitMinutes + " percig szünetelnek";
                return false;
            }

            // Boot folyamatban: a port ilyenkor még nem figyel, ezért a tálca
            // 20 s-onként ideérne — egy folyó indításra nem lehet másodikat
            // nyitni (a régi védelem csak a friss pid-fájlra hagyatkozott).
            // A korlát (120 s) hosszabb, mint a tálca beragadt-boot küszöbe
            // (90 s), ezért a beragadt folyamatot előbb a boot-őr leállítja,
            // és csak utána indulhat új — nem lesz párhuzamos példány.
            if (_lastStartUtc != DateTime.MinValue && !_lastTokenSeen && !_lastExited
                && (now - _lastStartUtc).TotalSeconds < 120)
            {
                reason = "boot-őr: indítás folyamatban (pid " + _lastPid + ", "
                    + (int)(now - _lastStartUtc).TotalSeconds + " s)";
                return false;
            }

            if (_attempt > 0)
            {
                if (now < _nextStartUtc)
                {
                    reason = "boot-őr: visszalépés — a következő próba még "
                        + Math.Max(0, (int)Math.Ceiling((_nextStartUtc - now).TotalSeconds))
                        + " s múlva (próbálkozás: " + _attempt + "/" + MaxAttempts + ")";
                    return false;
                }
                PrepareAttempt(now);
            }
            return true;
        }
    }

    /// <summary>Egy indítás kezdete (a tálca hívja, közvetlenül a node elindítása után).</summary>
    public void OnStart(int pid)
    {
        lock (_gate)
        {
            DateTime now = Clock();
            _attempt++;
            _lastPid = pid;
            _lastStartUtc = now;
            _lastTokenSeen = false;
            _lastExited = false;
            bool patchPresent = File.Exists(_patchPath);
            _safeMode = !patchPresent;
            Journal("start", "attempt=" + _attempt + " pid=" + pid + " patch=" + (patchPresent ? "present" : "absent")
                + " safeMode=" + (_safeMode ? "true" : "false"));
            Log("boot-őr: indítás #" + _attempt + " (pid " + pid + ", patch: "
                + (patchPresent ? "aktív" : "biztonságos mód") + ")");
        }
    }

    /// <summary>A friss token megérkezett: a boot sikeres volt.</summary>
    public void OnToken(string url)
    {
        lock (_gate)
        {
            if (_lastTokenSeen) return;
            _lastTokenSeen = true;
            DateTime now = Clock();
            long uptimeMs = _lastStartUtc == DateTime.MinValue
                ? -1
                : (long)Math.Max(0, (now - _lastStartUtc).TotalMilliseconds);
            Journal("token", "pid=" + _lastPid + " uptimeMs=" + uptimeMs.ToString(CultureInfo.InvariantCulture));

            _attempt = 0;
            _nextStartUtc = DateTime.MinValue;
            _circuitUntilUtc = DateTime.MinValue;
            _lastFailure = string.Empty;
            try { if (File.Exists(FailedPath)) File.Delete(FailedPath); } catch { }

            if (_safeMode)
            {
                _notice = "A Harness BIZTONSÁGOS MÓDBAN indult el: a cordis.patch.yml ki van kapcsolva. "
                    + "A kikapcsolt fájl a profil mappában .safe-* néven megvan; visszaállítás után indítsd újra a Harness-t.";
                Journal("token-safe-mode", null);
                Log("boot-őr: biztonságos módban indult el — a patch nincs betöltve");
            }
            else
            {
                SnapshotGood();
            }
        }
    }

    /// <summary>A tálca által indított Harness token nélkül kilépett.</summary>
    public void OnExit(int pid, int exitCode, long uptimeMs)
    {
        lock (_gate)
        {
            if (pid != _lastPid || _lastTokenSeen || _lastExited) return;
            _lastExited = true;
            _lastFailure = "kilépés token nélkül (exit " + exitCode + ", "
                + Math.Max(0, uptimeMs).ToString(CultureInfo.InvariantCulture) + " ms)";
            Journal("exit", "pid=" + pid + " exitCode=" + exitCode + " tokenSeen=false uptimeMs="
                + Math.Max(0, uptimeMs).ToString(CultureInfo.InvariantCulture));
            ScheduleRetry(Clock());
            Log("boot-őr: " + _lastFailure);
        }
    }

    /// <summary>Beragadt boot (van folyamat vagy port, de token nélkül): hiba, nem siker.</summary>
    public void OnStuck(int pid, string why)
    {
        lock (_gate)
        {
            if (pid != 0 && pid != _lastPid) return;
            if (_lastTokenSeen) return;
            _lastExited = true;
            _lastFailure = "beragadt boot: " + (why ?? "nincs token");
            Journal("stuck", "pid=" + pid + " reason=" + _lastFailure);
            ScheduleRetry(Clock());
            Log("boot-őr: " + _lastFailure);
        }
    }

    /// <summary>A tálca egy sorban kiírhatja a felhasználónak szánt értesítést (ha van).</summary>
    public bool TryConsumeNotice(out string text)
    {
        lock (_gate)
        {
            text = _notice;
            if (string.IsNullOrEmpty(text)) return false;
            _notice = null;
            return true;
        }
    }

    // ── eszkaláció ─────────────────────────────────────────────────────────
    /// <summary>
    /// Az első hiba után a jó patch visszaállítása, a második után a biztonságos
    /// mód. A harmadiktól nincs további eszkaláció: a visszalépés és az áramköri
    /// megszakító veszi át a szerepet.
    /// </summary>
    private void PrepareAttempt(DateTime now)
    {
        if (_attempt == 1) RestoreGood(now);
        else if (_attempt == 2) EnterSafeMode(now);
    }

    private void RestoreGood(DateTime now)
    {
        try
        {
            if (!File.Exists(GoodPath))
            {
                Journal("restore-skip", "nincs mentett jó patch");
                Log("boot-őr: nincs mentett jó patch — a visszaállítás kimarad");
                return;
            }
            if (File.Exists(_patchPath) && SameContent(_patchPath, GoodPath))
            {
                Journal("restore-noop", "a patch már a mentett jó változat");
                return;
            }
            string backup = _patchPath + ".failed-" + Stamp(now);
            if (File.Exists(_patchPath)) File.Copy(_patchPath, backup, true);
            CopyAtomic(GoodPath, _patchPath);
            _notice = "A Harness boot-ja elbukott — a cordis.patch.yml AUTOMATIKUSAN visszaállt az utolsó jól induló változatra."
                + " A hibás változat megmaradt: " + Path.GetFileName(backup);
            Journal("restore-good", "backup=" + Path.GetFileName(backup));
            Log("boot-őr: " + _notice);
        }
        catch (Exception ex)
        {
            Journal("restore-error", ex.Message);
            Log("boot-őr: visszaállítás hiba: " + ex.Message);
        }
    }

    private void EnterSafeMode(DateTime now)
    {
        try
        {
            string stamp = Stamp(now);
            string aside = null;
            if (File.Exists(_patchPath))
            {
                aside = _patchPath + ".safe-" + stamp;
                File.Move(_patchPath, aside);
            }
            string rejected = null;
            if (File.Exists(GoodPath))
            {
                rejected = GoodPath + ".rejected-" + stamp;
                File.Move(GoodPath, rejected);
            }
            _safeMode = true;
            WriteSafeModeFile(now, aside, rejected);
            _notice = "A Harness a javított patch-csel sem indult el — BIZTONSÁGOS MÓD: a cordis.patch.yml kikapcsolva."
                + " A fájl megmaradt: " + (aside == null ? "-" : Path.GetFileName(aside))
                + ". A felület az alap profillal indul.";
            Journal("safe-mode", "patch=" + (aside == null ? "-" : Path.GetFileName(aside))
                + " good=" + (rejected == null ? "-" : Path.GetFileName(rejected)));
            Log("boot-őr: " + _notice);
        }
        catch (Exception ex)
        {
            Journal("safe-mode-error", ex.Message);
            Log("boot-őr: biztonságos mód hiba: " + ex.Message);
        }
    }

    private void ScheduleRetry(DateTime now)
    {
        int index = Math.Max(0, Math.Min(BackoffSeconds.Length - 1, _attempt - 1));
        int seconds = BackoffSeconds[index];
        _nextStartUtc = now.AddSeconds(seconds);
        Journal("retry-scheduled", "delaySeconds=" + seconds + " at=" + Iso(_nextStartUtc));
        Log("boot-őr: következő próba " + seconds + " s múlva");
    }

    private void EnterCircuit(DateTime now)
    {
        _circuitUntilUtc = now.AddMinutes(CircuitMinutes);
        try
        {
            var sb = new StringBuilder();
            sb.Append("{\"at\":").Append(Json(Iso(now)))
              .Append(",\"attempts\":").Append(_attempt.ToString(CultureInfo.InvariantCulture))
              .Append(",\"lastFailure\":").Append(Json(_lastFailure))
              .Append(",\"patch\":").Append(Json(_patchPath))
              .Append(",\"safeMode\":").Append(_safeMode ? "true" : "false")
              .Append(",\"retryAfter\":").Append(Json(Iso(_circuitUntilUtc)))
              .Append(",\"journal\":").Append(Json(JournalPath))
              .Append('}');
            File.WriteAllText(FailedPath, sb.ToString(), new UTF8Encoding(false));
        }
        catch (Exception ex) { Log("boot-őr: failed-json hiba: " + ex.Message); }

        _notice = "A Harness " + _attempt + " kísérlet után sem indult el (utolsó hiba: " + _lastFailure + ")."
            + " A további indítás " + CircuitMinutes + " percig szünetel. Részletek: state\\harness-boot-failed.json";
        Journal("giveup", "attempts=" + _attempt + " retryAfter=" + Iso(_circuitUntilUtc));
        Log("boot-őr: " + _notice);

        // A feladás után a számláló nullázódik, hogy az áramkör lejárta után egy
        // friss sorozat indulhasson (a biztonságos mód beállítása megmarad).
        _attempt = 0;
    }

    // ── fájlok ─────────────────────────────────────────────────────────────
    private void SnapshotGood()
    {
        try
        {
            if (!File.Exists(_patchPath)) return;
            CopyAtomic(_patchPath, GoodPath);
            Journal("good-snapshot", null);
        }
        catch (Exception ex) { Log("boot-őr: jó patch mentése hiba: " + ex.Message); }
    }

    private void WriteSafeModeFile(DateTime now, string patchAside, string goodAside)
    {
        try
        {
            var sb = new StringBuilder();
            sb.Append("{\"at\":").Append(Json(Iso(now)))
              .Append(",\"active\":true")
              .Append(",\"patchAside\":").Append(Json(patchAside ?? string.Empty))
              .Append(",\"goodRejected\":").Append(Json(goodAside ?? string.Empty))
              .Append(",\"restore\":").Append(Json("A .safe-* fájlt nevezd vissza cordis.patch.yml-re, majd indítsd újra a Harness-t."))
              .Append('}');
            File.WriteAllText(SafeModePath, sb.ToString(), new UTF8Encoding(false));
        }
        catch (Exception ex) { Log("boot-őr: safe-mode-json hiba: " + ex.Message); }
    }

    private static void CopyAtomic(string from, string to)
    {
        string tmp = to + ".tmp";
        File.Copy(from, tmp, true);
        if (File.Exists(to)) File.Delete(to);
        File.Move(tmp, to);
    }

    private static bool SameContent(string a, string b)
    {
        try
        {
            byte[] x = File.ReadAllBytes(a);
            byte[] y = File.ReadAllBytes(b);
            if (x.Length != y.Length) return false;
            for (int i = 0; i < x.Length; i++) if (x[i] != y[i]) return false;
            return true;
        }
        catch { return false; }
    }

    private static string Stamp(DateTime now)
    {
        // Másodperc + rövid véletlen: ugyanabban a másodpercben két eszkaláció
        // se írja felül egymás mentését (a név ütközése kivételt dobna).
        return now.ToLocalTime().ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture)
            + "-" + Guid.NewGuid().ToString("N").Substring(0, 4);
    }

    private static string Iso(DateTime utc)
    {
        return utc.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
    }

    private void Journal(string evt, string detail)
    {
        try
        {
            var sb = new StringBuilder();
            sb.Append("{\"at\":").Append(Json(Iso(Clock())))
              .Append(",\"event\":").Append(Json(evt))
              .Append(",\"attempt\":").Append(_attempt.ToString(CultureInfo.InvariantCulture));
            if (!string.IsNullOrEmpty(detail)) sb.Append(",\"detail\":").Append(Json(detail));
            sb.Append('}');

            string line = sb.ToString();
            if (File.Exists(JournalPath) && new FileInfo(JournalPath).Length > 1024 * 1024)
            {
                string rotated = JournalPath + ".1";
                if (File.Exists(rotated)) File.Delete(rotated);
                File.Move(JournalPath, rotated);
            }
            File.AppendAllText(JournalPath, line + Environment.NewLine, new UTF8Encoding(false));
        }
        catch { }
    }

    private static string Json(string value)
    {
        if (value == null) return "null";
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    private void Log(string message)
    {
        try { _log(message); } catch { }
    }
}

using System;
using System.Collections.Generic;
using System.IO;

/// <summary>
/// A HarnessBootGuard viselkedésének determinisztikus tesztje (hálózat és
/// valódi folyamatok nélkül). Fordítás és futtatás:
///   tools\test-boot-guard.ps1
///
/// A teszt a mért 2026-12-01-i forgatókönyvet játssza újra: rossz patch →
/// sikertelen boot → automatikus visszaállítás → ismételt hiba → biztonságos
/// mód → sikeres token, valamint a visszalépést, az áramköri megszakítót és a
/// token utáni kilépés figyelmen kívül hagyását.
/// </summary>
internal static class HarnessBootGuardTest
{
    private static int _failed;
    private static DateTime _now = new DateTime(2026, 12, 1, 4, 0, 0, DateTimeKind.Utc);

    private static void Check(bool ok, string what)
    {
        if (ok) Console.WriteLine("PASS  " + what);
        else { _failed++; Console.WriteLine("FAIL  " + what); }
    }

    public static int Main()
    {
        string root = Path.Combine(Path.GetTempPath(), "dsh-bootguard-" + Guid.NewGuid().ToString("N"));
        try
        {
            RunScenario(root);
        }
        catch (Exception ex)
        {
            _failed++;
            Console.WriteLine("FAIL  kivétel: " + ex);
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
        Console.WriteLine(_failed == 0 ? "ALL PASSED" : _failed + " FAILED");
        return _failed == 0 ? 0 : 1;
    }

    private static void RunScenario(string root)
    {
        Directory.CreateDirectory(root);
        string patch = Path.Combine(root, "cordis.patch.yml");
        string good = Path.Combine(root, "harness-patch.good.yml");
        File.WriteAllText(patch, "patch-A");

        var logs = new List<string>();
        var g = new HarnessBootGuard(root, patch, m => logs.Add(m));
        g.Clock = () => _now;

        // ── 1. a jó patch mentése ─────────────────────────────────────────
        g.SeedGoodIfMissing();
        Check(File.Exists(good) && File.ReadAllText(good) == "patch-A", "seed: a működő patch elmentve");
        Check(!string.IsNullOrEmpty(g.PatchPath), "a patch útja elérhető");

        // ── 2. rossz patch + sikertelen boot → visszaállítás ──────────────
        File.WriteAllText(patch, "patch-ROSSZ");
        string reason;
        Check(g.ShouldStart(out reason), "1. indítás engedve");
        Check(g.JustExitedWithoutToken == false, "indítás előtt nincs kilépés-jelzés");
        g.OnStart(100);
        Check(g.Attempt == 1, "az indítás számlálója 1");
        Check(!g.ShouldStart(out reason), "a folyó boot alatt nincs második indítás");
        _now = _now.AddSeconds(9);
        g.OnExit(100, 1, 9000);
        Check(g.JustExitedWithoutToken, "token nélküli kilépés jelzése bekapcsolt");
        Check(!g.ShouldStart(out reason), "a hiba után visszalépés van érvényben");
        _now = _now.AddSeconds(16);
        Check(g.ShouldStart(out reason), "15 s után a visszalépés lejár");
        Check(File.ReadAllText(patch) == "patch-A", "a jó patch automatikusan visszaállt");
        Check(Directory.GetFiles(root, "cordis.patch.yml.failed-*").Length == 1, "a hibás patch megmaradt .failed néven");
        string failedCopy = Directory.GetFiles(root, "cordis.patch.yml.failed-*")[0];
        Check(File.ReadAllText(failedCopy) == "patch-ROSSZ", "a .failed másolat tartalma a hibás változat");
        Check(logs.Count > 0, "a boot-őr naplóz");

        // ── 3. második hiba → biztonságos mód ─────────────────────────────
        g.OnStart(101);
        _now = _now.AddSeconds(8);
        g.OnExit(101, 1, 8000);
        _now = _now.AddSeconds(31);
        Check(g.ShouldStart(out reason), "a második hiba után indulhat (safe mode)");
        Check(!File.Exists(patch), "safe mode: a patch félre van téve");
        Check(Directory.GetFiles(root, "cordis.patch.yml.safe-*").Length == 1, "a félretett patch .safe néven megvan");
        Check(Directory.GetFiles(root, "harness-patch.good.yml.rejected-*").Length == 1, "a rossz jó-patch elutasítva");
        Check(File.Exists(g.SafeModePath), "safe mode jelölő megvan");

        // ── 4. biztonságos módú sikeres boot ──────────────────────────────
        g.OnStart(102);
        Check(g.SafeModeActive, "az indítás biztonságos módban történt");
        _now = _now.AddSeconds(6);
        g.OnToken("http://127.0.0.1:3080/?token=abc");
        Check(g.Attempt == 0, "sikeres token után a számláló nullázódik");
        Check(!File.Exists(g.FailedPath), "sikeres boot után nincs failed-json");
        string notice;
        Check(g.TryConsumeNotice(out notice) && notice.IndexOf("BIZTONSÁGOS", StringComparison.Ordinal) >= 0,
            "a biztonságos módot értesítés mondja ki");
        Check(!g.TryConsumeNotice(out notice), "az értesítés csak egyszer jön");

        // ── 5. token utáni kilépés nem hiba ──────────────────────────────
        g.OnStart(103);
        g.OnToken("http://127.0.0.1:3080/?token=def");
        g.OnExit(103, 1, 1000);
        Check(g.Attempt == 0, "a token utáni kilépés nem számít sikertelen indításnak");

        // ── 6. áramköri megszakító (külön könyvtár) ───────────────────────
        string root2 = Path.Combine(root, "giveup");
        Directory.CreateDirectory(root2);
        string patch2 = Path.Combine(root2, "cordis.patch.yml");
        File.WriteAllText(patch2, "x");
        var g2 = new HarnessBootGuard(root2, patch2, m => { });
        g2.Clock = () => _now;
        g2.MaxAttempts = 3;
        g2.BackoffSeconds = new[] { 1, 1, 1 };
        for (int i = 0; i < 3; i++)
        {
            Check(g2.ShouldStart(out reason), "giveup: indítás " + (i + 1));
            g2.OnStart(200 + i);
            g2.OnExit(200 + i, 1, 100);
            _now = _now.AddSeconds(2);
        }
        Check(!g2.ShouldStart(out reason), "3 hiba után az áramkör lezár");
        Check(File.Exists(g2.FailedPath), "a feladást failed-json rögzíti");
        _now = _now.AddMinutes(11);
        Check(g2.ShouldStart(out reason), "az áramkör lejárta után újra próbálható");

        // ── 7. hiányzó jó patch: a visszaállítás nem hibázik el ──────────
        string root3 = Path.Combine(root, "nogood");
        Directory.CreateDirectory(root3);
        string patch3 = Path.Combine(root3, "cordis.patch.yml");
        File.WriteAllText(patch3, "y");
        var g3 = new HarnessBootGuard(root3, patch3, m => { });
        g3.Clock = () => _now;
        g3.ShouldStart(out reason);
        g3.OnStart(300);
        g3.OnExit(300, 1, 10);
        _now = _now.AddSeconds(16);
        Check(g3.ShouldStart(out reason), "mentés nélkül is indul (nincs kivétel)");
        Check(File.ReadAllText(patch3) == "y", "mentés nélkül a patch érintetlen");
    }
}

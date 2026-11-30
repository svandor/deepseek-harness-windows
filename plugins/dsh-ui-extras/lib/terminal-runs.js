/**
 * dsh-ui-extras/terminal-runs — a terminál-panel futás-választásának TISZTA
 * logikája (nincs FS, nincs spawn), ezért tesztelhető.
 *
 * MIÉRT: a panel `RUNS` nyilvántartása a HOST processzben él, egy folyamat
 * szolgál ki MINDEN munkamenetet. A kiválasztás eddig CSAK a munkaterület
 * szerint döntött (`latestLiveRun()` + `run.workspace !== workspace`), ezért két,
 * UGYANABBAN a munkaterületen dolgozó munkamenet ugyanabba a shellbe írt.
 * MÉRT ESET (2026-11-30): 27 párhuzamos terminál-shell 6 munkaterületen, és a
 * saját diagnosztikai parancs egy Raider-munkamenet `pull-live.ps1`-je mellé
 * került — a munkamenetek egymás parancsait szúrták be.
 *
 * A javítás: a terminal tool a kérésbe `clientId`-t tesz (a hívó munkamenet
 * azonosítója), és a host CSAK a saját futását használja újra. Ha a kérés nem
 * hozza (régi kliens, vagy a felhasználó a panelből indított terminált), a
 * korábbi viselkedés érvényes — a felhasználó panelje nem törik el.
 */

/**
 * @typedef {object} TerminalRunLike
 * @property {string} [workspace] a futás kanonikus munkaterülete
 * @property {string} [owner] a létrehozó munkamenet azonosítója ("" = ismeretlen)
 * @property {boolean} [done] a shell kilépett-e
 * @property {boolean} [recovered] korábbi bootból visszatöltött (nem írható)
 * @property {string} [startedAt] ISO időbélyeg
 */

/**
 * Melyik élő terminált használja újra egy `action=run` kérés?
 *
 * - `clientId` nélkül (""): a munkaterület legfrissebb ÍRHATÓ élő futása —
 *   ez a korábbi viselkedés, csak a globális „legfrissebb" helyett a
 *   munkaterületre szűrve (a régi kód fölöslegesen indított újat, ha a
 *   legfrissebb futás más munkaterületen volt).
 * - `clientId`-vel: kizárólag a SAJÁT futás, és csak ha ugyanabban a
 *   munkaterületben van; különben null (új shell indul).
 *
 * @param {Array<TerminalRunLike>} runs a futás-rekordok
 * @param {string} workspace a kért munkaterület
 * @param {string} [clientId] a hívó munkamenet azonosítója
 * @returns {TerminalRunLike|null} újrahasznosítható futás, vagy null
 */
export function pickReusableRun(runs, workspace, clientId) {
  if (typeof workspace !== "string" || workspace.length === 0) return null;
  const list = Array.isArray(runs) ? runs : [];
  /** Írható (nem lezárt, nem visszatöltött) futások. */
  const writable = list.filter(
    (run) => run !== null && typeof run === "object" && run.done !== true && run.recovered !== true,
  );
  /** A legfrissebb a megadott halmazból (ISO időbélyeg szerint). */
  const newest = (candidates) =>
    candidates.reduce((best, run) => (String(run.startedAt ?? "") > String(best.startedAt ?? "") ? run : best));

  const id = typeof clientId === "string" ? clientId : "";
  if (id === "") {
    const sameWorkspace = writable.filter((run) => run.workspace === workspace);
    return sameWorkspace.length > 0 ? newest(sameWorkspace) : null;
  }

  const owned = writable.filter((run) => run.owner === id);
  if (owned.length === 0) return null;
  const newestOwned = newest(owned);
  return newestOwned.workspace === workspace ? newestOwned : null;
}

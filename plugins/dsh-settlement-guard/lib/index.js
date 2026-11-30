/**
 * dsh-settlement-guard — a háttér-ágens lezárási közlése NE legyen a kör válasza.
 *
 * MIÉRT (mért eset, 2026-11-30 05:30Z, L12 „Chatbot működése és biztonsága”,
 * `session-527f92d1`; a valódi session-naplóból): a szülő a 1/42. lépésben
 * elkészítette a teljes választ, és EBBEN a lépésben megérkezett az egyik
 * leállított gyerek közlése is (a modell figyelmen kívül hagyta). A kör 1/43.
 * lépésében viszont már csak a MÁSIK gyerek közlése érkezett — a modell erre
 * „válaszolt”: „A leállítás megtörtént, a háttér-ágens nem végzett további
 * munkát. …” Mivel a felület a kör utolsó assistant-üzenetét mutatja, ez lett a
 * látható válasz a valódi helyett; a felhasználó azt írta: „nem kaptam választ”.
 *
 * MIT TESZ: a `agent/pre-step` vízesésben elnyeli a lépést (üres üzenet-lista),
 * ha a lépés KIZÁRÓLAG olyan lezárási közléseket tartalmaz, amelyeket a szülő a
 * saját `interrupt_agent` hívásával idézett elő, ÉS a kör már befejezte a
 * munkáját (az utolsó assistant-üzenet szöveg volt, tool-hívás nélkül). Így a
 * kör a valódi válasszal zárul.
 *
 * MI NEM TÖRTÉNIK: a mért 1/42. lépést (ahol a közlés mellett a VALÓDI válasz
 * született) a plugin nem nyeli el (a kör még dolgozott: az előző üzenet
 * tool-hívás volt). A magától végző gyerek jelentése, a hiba/keret-elfogyás
 * közlése, a valódi felhasználói input és minden ismeretlen alak VÁLTOZATLANUL
 * megy tovább — a delegálás és a hibakezelés nem változik.
 *
 * BIZTONSÁG: a plugin SOHA nem rontja el a kört: minden ág try/catch-ben fut,
 * hiba esetén a döntés VÁLTOZATLANUL megy tovább (`next()`), a bootot nem állítja
 * meg, és a naplózás hibája nem hathat a működésre.
 */
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assistantTurnState,
  createInterruptRegistry,
  decidePreStep,
  interruptTargetOf,
  interruptTargetOfExec,
  messageText,
  noticeChildId
} from './guard.js';

/** A plugin neve a boot gráfban. */
const name = 'dsh-settlement-guard';

/** Nincs kötelező szolgáltatás: a `agent/pre-step` és a `session/event` mindig él. */
const inject = [];

/** Napló felső korlát: ennyi után a fájl újraindul (ne hízzon). */
const LOG_MAX_BYTES = 512 * 1024;

/** Egyszerre ennyi session nyilvántartását tartjuk (a régieket elengedjük). */
const MAX_SESSIONS = 256;

/**
 * session-azonosító → a szülő által kért leállítások nyilvántartása.
 * Szándékosan MODUL-szintű: a DSH egy host-processzben futtat minden sessiont,
 * a plugin-példány pedig ágens-enként jön létre, ezért a közös Map kell.
 * @type {Map<string, ReturnType<typeof createInterruptRegistry>>}
 */
const REGISTRIES = new Map();

/**
 * session-azonosító → az utolsó assistant-üzenet összegzése
 * (`{turn, step, hasText, hasToolCalls}`). Ebből tudja a plugin, hogy a kör
 * befejezte-e a munkáját — enélkül nem nyeli el a közlést.
 * @type {Map<string, {turn: number, step: number, hasText: boolean, hasToolCalls: boolean}>}
 */
const LAST_ASSISTANT = new Map();

/** A napló alapértelmezett helye: a DSH home (a harness processze írhatja). */
function defaultLogPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(home, 'settlement-guard.log');
}

/** Biztonságos logger: a plugin soha ne essen el a logon. */
function logLine(ctx, level, message) {
  try {
    ctx?.logger?.[level]?.(`[${name}] ${message}`);
  } catch {
    /* a log nem kritikus */
  }
}

/** Egy döntés naplózása (bizonyíték + mérés). */
function appendLog(file, entry) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > LOG_MAX_BYTES) truncateSync(file, 0);
    } catch {
      /* még nincs fájl */
    }
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    /* a napló nem hathat a működésre */
  }
}

/** A Map kulcsa: a session-azonosító, vagy `unknown`. */
function sessionKey(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown';
}

/** Egy session nyilvántartása (korlátos méretben). */
function registryFor(sessionId, ttlMs) {
  const key = sessionKey(sessionId);
  let registry = REGISTRIES.get(key);
  if (registry === undefined) {
    registry = createInterruptRegistry(ttlMs === undefined ? {} : { ttlMs });
    REGISTRIES.set(key, registry);
    trimMap(REGISTRIES);
  }
  return registry;
}

/** A legrégebbi bejegyzés elengedése, ha túl sok session gyűlt össze. */
function trimMap(map) {
  while (map.size > MAX_SESSIONS) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

/**
 * Plugin belépési pont.
 * @param {object} ctx
 * @param {{enabled?: boolean, logPath?: string, ttlMinutes?: number}} [config]
 */
function apply(ctx, config = {}) {
  const enabled = config.enabled !== false;
  const logFile =
    typeof config.logPath === 'string' && config.logPath !== '' ? config.logPath : defaultLogPath();
  const ttlMs =
    Number.isFinite(config.ttlMinutes) ? Math.max(1, config.ttlMinutes) * 60 * 1000 : undefined;

  /**
   * Session-esemény: a szülő leállítási kérése + az utolsó assistant-üzenet.
   * @param {{id?: string}} session
   * @param {object} event
   */
  function onSessionEvent(session, event) {
    try {
      if (event?.type === 'assistant/message') {
        const data = event.data ?? {};
        const state = assistantTurnState(data.message, data.turn, data.step);
        const key = sessionKey(session?.id);
        LAST_ASSISTANT.set(key, state);
        trimMap(LAST_ASSISTANT);
        return;
      }
      const childId = interruptTargetOf(event);
      if (childId === undefined) return;
      const registry = registryFor(session?.id, ttlMs);
      if (registry.record(childId, 'session-event')) {
        appendLog(logFile, {
          at: new Date().toISOString(),
          kind: 'interrupt-recorded',
          session: session?.id,
          child: childId,
          via: 'session-event'
        });
      }
    } catch (error) {
      logLine(ctx, 'warn', `session-esemény feldolgozási hiba: ${String(error)}`);
    }
  }

  if (!enabled) {
    logLine(ctx, 'info', 'kikapcsolva (enabled: false)');
    return;
  }

  // --- 1) Session-események: leállítási kérések + utolsó assistant ----------
  try {
    ctx.on('session/event', onSessionEvent);
  } catch (error) {
    logLine(ctx, 'warn', `a session/event figyelő nem regisztrálható: ${String(error)}`);
  }

  // --- 1b) Ugyanaz a `tools/post-execute` payloadból (tartalék út) ---------
  try {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      try {
        const childId = interruptTargetOfExec(exec);
        if (childId !== undefined) {
          const sessionId = exec?.agent?.session?.id;
          const registry = registryFor(sessionId, ttlMs);
          if (registry.record(childId, 'tool-result')) {
            appendLog(logFile, {
              at: new Date().toISOString(),
              kind: 'interrupt-recorded',
              session: sessionId,
              child: childId,
              via: 'tool-result'
            });
          }
        }
      } catch (error) {
        logLine(ctx, 'warn', `interrupt rögzítés hiba (post-execute): ${String(error)}`);
      }
      return next();
    });
  } catch (error) {
    logLine(ctx, 'warn', `a tools/post-execute figyelő nem regisztrálható: ${String(error)}`);
  }

  // --- 2) A lépés kapuja: a lezárási közlés ne legyen modell-válasz --------
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      try {
        if (decision === null || typeof decision !== 'object') return decision;
        if (decision.kind !== 'enter') return decision;
        const agent = payload?.agent;
        const registry = registryFor(agent?.session?.id, ttlMs);
        const verdict = decidePreStep({
          messages: decision.messages,
          registry,
          turn: payload?.turn,
          assistant: LAST_ASSISTANT.get(sessionKey(agent?.session?.id))
        });
        if (!verdict.suppress) {
          if (verdict.reason !== 'no-notice' && verdict.reason !== 'no-messages') {
            logLine(ctx, 'info', `közlés meghagyva (${verdict.reason})`);
          }
          return decision;
        }
        const notices = (Array.isArray(decision.messages) ? decision.messages : []).map((message) => ({
          child: noticeChildId(message),
          text: messageText(message).replace(/\s+/gu, ' ').slice(0, 240)
        }));
        appendLog(logFile, {
          at: new Date().toISOString(),
          kind: 'suppress',
          session: agent?.session?.id,
          turn: payload?.turn,
          step: payload?.step,
          children: verdict.children,
          notices
        });
        logLine(
          ctx,
          'info',
          `lezárási közlés(ek) elnyelve (${(verdict.children ?? []).join(', ')}), a kör a valódi válasszal zárul`
        );
        // A lépés üresen indul: a hurok lezárja a kört (nincs modell-hívás).
        return { ...decision, messages: [] };
      } catch (error) {
        logLine(ctx, 'warn', `pre-step döntési hiba (változatlanul engedve): ${String(error)}`);
        return decision;
      }
    });
  } catch (error) {
    logLine(ctx, 'warn', `a agent/pre-step figyelő nem regisztrálható: ${String(error)}`);
  }

  logLine(ctx, 'info', `aktív (napló: ${logFile}${ttlMs === undefined ? '' : `, ttl: ${ttlMs} ms`})`);
}

export { apply, inject, name };

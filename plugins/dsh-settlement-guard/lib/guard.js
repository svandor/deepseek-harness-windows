/**
 * dsh-settlement-guard — tiszta logika (harness nélkül tesztelhető).
 *
 * A DSH a háttér-alügynök lezárulását EGY user-szerepű üzenettel közli a
 * szülővel (`source.kind: 'subagent-settled'`), és ha a szülő éppen futó körben
 * van, a közlést a KÖVETKEZŐ lépésbe csúsztatja (`steer`). A modell erre a
 * közlésre „válaszol” — és mivel a kör látható válasza az UTOLSÓ assistant-
 * üzenet, a valódi válasz HELYETT ez a meta-mondat jelenik meg.
 *
 * MÉRT ESET (2026-11-30 05:30:21–25Z, L12 „Chatbot működése és biztonsága”,
 * session-527f92d1), a valódi session-naplóból:
 *   - 1/42. lépés: a belépő üzenet a gyerek lezárási közlése, a modell viszont
 *     EBBEN a lépésben adta a teljes, valódi választ (a közlést figyelmen kívül
 *     hagyta) — ezt a lépést tehát TILOS elnyelni;
 *   - 1/43. lépés: a modell előző üzenete (1/42) szöveg volt, tool-hívás nélkül,
 *     azaz a kör már lezárt; a következő lépésbe megérkező közlésre a modell
 *     „válaszolt”: „A leállítás megtörtént, a háttér-ágens nem végzett további
 *     munkát. …” — EZ lett a látható válasz a valódi helyett.
 *
 * Ezért a döntés nem azon múlik, hogy „van-e közlés”, hanem hogy a kör MÁR
 * befejezte-e a munkáját (az utolsó assistant-üzenet szöveg volt, tool-hívás
 * nélkül) — csak ekkor nyeli el a közlést a plugin.
 */

/** A DSH lezárási közlés forrás-típusa. */
export const NOTICE_KIND = 'subagent-settled';

/** A közlés szövegének kezdete (fallback, ha a `source` nem elérhető). */
const SETTLEMENT_LINE =
  /^Background subagent\s+([0-9a-fA-F][0-9a-fA-F-]{7,})\s+(?:was stopped before it finished|finished and will do no further work|ran out of room before it finished|declined the task|failed before it finished|ended abnormally)/u;

/** A közlés szöveg-részei. */
export function textBlocks(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((part) => part && typeof part === 'object' && part.type === 'text')
    .map((part) => String(part.text ?? ''));
}

/** A közlés teljes szövege (egy sorba tördelve, naplózáshoz). */
export function messageText(message) {
  return textBlocks(message).join('\n');
}

/**
 * DSH lezárási közlés? Elsődlegesen a `source.kind`, fallbackként a mért szöveg.
 * @param {object} message
 * @returns {boolean}
 */
export function isSettlementNotice(message) {
  if (message === null || typeof message !== 'object') return false;
  if (message.source?.kind === NOTICE_KIND) return true;
  if (String(message.role ?? 'user') !== 'user') return false;
  const first = textBlocks(message)[0] ?? '';
  return SETTLEMENT_LINE.test(first);
}

/**
 * A közlésben szereplő gyerek-ágens azonosítója.
 * @param {object} message
 * @returns {string | undefined}
 */
export function noticeChildId(message) {
  const sender = message?.source?.senderSessionId;
  if (typeof sender === 'string' && sender !== '') return sender;
  const first = textBlocks(message)[0] ?? '';
  const match = SETTLEMENT_LINE.exec(first);
  return match === null ? undefined : match[1];
}

/**
 * Kontextus-jellegű üzenet (nem valódi felhasználói/ágens input): a DSH
 * rendszer-kontextusa és a plugin-üzenetek is `source.kind: 'plugin'`-nal jönnek.
 * @param {object} message
 * @returns {boolean}
 */
export function isContextOnly(message) {
  if (isSettlementNotice(message)) return true;
  return message?.source?.kind === 'plugin';
}

/** Tool-argumentum (objektum vagy JSON-string) biztonságos olvasása. */
export function parseToolArguments(value) {
  if (value !== null && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Egy `tool/call` session-eseményből az `interrupt_agent` cél-gyereke. */
export function interruptTargetOf(event) {
  if (event === null || typeof event !== 'object') return undefined;
  if (event.type !== 'tool/call') return undefined;
  const data = event.data ?? {};
  if (String(data.name ?? '') !== 'interrupt_agent') return undefined;
  const args = parseToolArguments(data.arguments);
  const target = args?.agent_id;
  return typeof target === 'string' && target !== '' ? target : undefined;
}

/** A `tools/post-execute` payload-jából az `interrupt_agent` cél-gyereke. */
export function interruptTargetOfExec(exec) {
  if (exec === null || typeof exec !== 'object') return undefined;
  if (String(exec.name ?? '') !== 'interrupt_agent') return undefined;
  const args = parseToolArguments(exec.arguments);
  const target = args?.agent_id;
  return typeof target === 'string' && target !== '' ? target : undefined;
}

/**
 * Egy assistant-üzenet összegzése: volt-e benne szöveg, illetve tool-hívás?
 *
 * MIÉRT: a kör akkor van „lezárt” állapotban, ha az utolsó assistant-üzenet
 * SZÖVEG volt, tool-hívás nélkül. Csak ekkor szabad a lezárási közlést elnyelni
 * (különben a mért 1/42. lépés valódi válasza veszne el).
 * @param {object} message - az `assistant/message` esemény message mezője.
 * @param {number} turn
 * @param {number} step
 * @returns {{turn: number, step: number, hasText: boolean, hasToolCalls: boolean}}
 */
export function assistantTurnState(message, turn, step) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const hasText = content.some((part) => part?.type === 'text' && String(part.text ?? '').trim() !== '');
  const hasToolCalls = content.some((part) => part?.type === 'tool-call' || part?.type === 'tool_use');
  return { turn, step, hasText, hasToolCalls };
}

/**
 * Ki kérte a leállítást? Korlátos, lejáró nyilvántartó (nem nő a végtelenségig).
 * @param {{ttlMs?: number, max?: number, now?: () => number}} [options]
 */
export function createInterruptRegistry(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 15 * 60 * 1000;
  const max = Number.isFinite(options.max) ? options.max : 500;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** @type {Map<string, {at: number, via: string}>} */
  const entries = new Map();

  function prune() {
    const stamp = now();
    for (const [id, entry] of entries) {
      if (stamp - entry.at > ttlMs) entries.delete(id);
    }
    while (entries.size > max) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
  }

  return {
    record(id, via = 'unknown') {
      if (typeof id !== 'string' || id === '') return false;
      prune();
      entries.set(id, { at: now(), via });
      return true;
    },
    has(id) {
      prune();
      return entries.has(id);
    },
    size() {
      prune();
      return entries.size;
    }
  };
}

/**
 * A lépés-engedély döntés.
 *
 * Elnyelés CSAK akkor, ha mind teljesül:
 *   1) a belépő üzenetek között van lezárási közlés;
 *   2) nincs valódi felhasználói/ágens-input (a plugin-kontextus nem számít);
 *   3) minden közlés olyan gyerekről szól, amelyet ez a szülő a SAJÁT
 *      `interrupt_agent` hívásával állított le;
 *   4) a kör MÁR befejezte a munkáját: az utolsó assistant-üzenet ebben a
 *      körben szöveg volt, tool-hívás nélkül.
 *
 * @param {{messages?: unknown, registry?: {has: (id: string) => boolean}, turn?: number, assistant?: {turn: number, hasText: boolean, hasToolCalls: boolean}}} input
 * @returns {{suppress: boolean, reason: string, children?: string[]}}
 */
export function decidePreStep(input = {}) {
  const messages = input.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { suppress: false, reason: 'no-messages' };
  }
  const notices = [];
  let realInput = 0;
  for (const message of messages) {
    if (isSettlementNotice(message)) notices.push(message);
    else if (!isContextOnly(message)) realInput += 1;
  }
  if (notices.length === 0) return { suppress: false, reason: 'no-notice' };
  if (realInput > 0) return { suppress: false, reason: 'real-input-present' };
  const children = notices.map(noticeChildId);
  if (children.some((id) => id === undefined)) {
    return { suppress: false, reason: 'unknown-child' };
  }
  const missing = children.filter((id) => input.registry?.has?.(id) !== true);
  if (missing.length > 0) {
    return { suppress: false, reason: 'child-not-interrupted', children: missing };
  }
  const assistant = input.assistant;
  if (assistant === undefined || assistant === null) {
    return { suppress: false, reason: 'no-assistant-record' };
  }
  if (Number.isFinite(input.turn) && assistant.turn !== input.turn) {
    return { suppress: false, reason: 'other-turn' };
  }
  if (assistant.hasToolCalls === true) {
    return { suppress: false, reason: 'turn-still-working' };
  }
  if (assistant.hasText !== true) {
    return { suppress: false, reason: 'no-answer-text' };
  }
  return { suppress: true, reason: 'concluded-turn-notice-only', children };
}

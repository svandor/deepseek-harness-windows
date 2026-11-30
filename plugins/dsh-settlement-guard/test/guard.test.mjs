/**
 * A dsh-settlement-guard TISZTA logikája — a 2026-11-30-i MÉRT eset szövegeivel.
 *
 * Futtatás: `node plugins/dsh-settlement-guard/test/guard.test.mjs`
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assistantTurnState,
  createInterruptRegistry,
  decidePreStep,
  interruptTargetOf,
  interruptTargetOfExec,
  isContextOnly,
  isSettlementNotice,
  messageText,
  noticeChildId,
  parseToolArguments
} from '../lib/guard.js';

const CHILD_A = '54157422-d7e2-41df-87a8-d39d923ac4cf';
const CHILD_B = '4894b917-503a-4f3e-88f2-d4b03ab92201';

/**
 * A DSH által TÉNYLEGESEN előállított közlés (a session-naplóból, seq 272):
 * `createSettlementMessage(childId, {stopReason:'aborted'})`.
 */
function measuredNotice(childId) {
  return {
    role: 'user',
    id: `notice-${childId}`,
    content: [
      { type: 'text', text: `Background subagent ${childId} was stopped before it finished.` },
      { type: 'text', text: 'Its closing message:' },
      { type: 'reasoning', text: 'Mostanézzük még a szükséges részeket…' }
    ],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: `Background subagent ${childId} was stopped before it finished.`,
      senderSessionId: childId
    }
  };
}

const USER_MESSAGE = {
  role: 'user',
  id: 'u1',
  content: [{ type: 'text', text: 'hogy működik most pontosan a chatbot a weboldalon?' }],
  source: { kind: 'user' }
};

const CONTEXT_MESSAGE = {
  role: 'user',
  id: 'ctx1',
  content: [{ type: 'text', text: 'runtime context snapshot' }],
  source: { kind: 'plugin', plugin: 'dsh-agent-loop', form: 'snapshot' }
};

/** A kör LEZÁRT: az utolsó assistant-üzenet szöveg volt, tool-hívás nélkül. */
const ANSWERED = { turn: 1, step: 42, hasText: true, hasToolCalls: false };
/** A kör MÉG DOLGOZIK: az utolsó assistant-üzenet tool-hívás volt. */
const WORKING = { turn: 1, step: 41, hasText: false, hasToolCalls: true };

test('a lezárási közlés felismerése a source.kind alapján', () => {
  assert.equal(isSettlementNotice(measuredNotice(CHILD_A)), true);
});

test('a lezárási közlés felismerése szöveg-fallbackkel (ha nincs source)', () => {
  const message = {
    role: 'user',
    content: [{ type: 'text', text: `Background subagent ${CHILD_A} was stopped before it finished.` }]
  };
  assert.equal(isSettlementNotice(message), true);
});

test('a normál felhasználói üzenet NEM közlés', () => {
  assert.equal(isSettlementNotice(USER_MESSAGE), false);
  assert.equal(isSettlementNotice({ role: 'user', content: [{ type: 'text', text: 'nem kaptam választ' }] }), false);
});

test('a közlés gyerek-azonosítója: source, majd szöveg', () => {
  assert.equal(noticeChildId(measuredNotice(CHILD_B)), CHILD_B);
  assert.equal(
    noticeChildId({ role: 'user', content: [{ type: 'text', text: `Background subagent ${CHILD_B} failed before it finished.` }] }),
    CHILD_B
  );
  assert.equal(noticeChildId(USER_MESSAGE), undefined);
});

test('a közlés szövege egy sorba tördelve olvasható (naplóhoz)', () => {
  assert.match(messageText(measuredNotice(CHILD_A)), /Its closing message:/u);
});

test('kontextus-jellegű üzenet: plugin-forrás és közlés', () => {
  assert.equal(isContextOnly(CONTEXT_MESSAGE), true);
  assert.equal(isContextOnly(measuredNotice(CHILD_A)), true);
  assert.equal(isContextOnly(USER_MESSAGE), false);
});

test('tool-argumentum: objektum, JSON-string, hibás bemenet', () => {
  assert.deepEqual(parseToolArguments({ agent_id: CHILD_A }), { agent_id: CHILD_A });
  assert.deepEqual(parseToolArguments('{"agent_id":"x"}'), { agent_id: 'x' });
  assert.equal(parseToolArguments('nem json'), undefined);
  assert.equal(parseToolArguments(''), undefined);
  assert.equal(parseToolArguments(null), undefined);
});

test('az interrupt_agent hívás felismerése a session-eseményből', () => {
  const event = {
    type: 'tool/call',
    data: { name: 'interrupt_agent', arguments: JSON.stringify({ agent_id: CHILD_A }) }
  };
  assert.equal(interruptTargetOf(event), CHILD_A);
  assert.equal(interruptTargetOf({ type: 'tool/call', data: { name: 'subagent', arguments: '{}' } }), undefined);
  assert.equal(interruptTargetOf({ type: 'tool/result' }), undefined);
  assert.equal(interruptTargetOf(null), undefined);
});

test('az interrupt_agent hívás felismerése a tools/post-execute payloadból', () => {
  assert.equal(interruptTargetOfExec({ name: 'interrupt_agent', arguments: { agent_id: CHILD_B } }), CHILD_B);
  assert.equal(interruptTargetOfExec({ name: 'write', arguments: { agent_id: CHILD_B } }), undefined);
  assert.equal(interruptTargetOfExec(undefined), undefined);
});

test('assistant-üzenet összegzése: szöveg vs. tool-hívás', () => {
  const answered = assistantTurnState({ content: [{ type: 'text', text: 'kész a válasz' }] }, 1, 42);
  assert.deepEqual(answered, { turn: 1, step: 42, hasText: true, hasToolCalls: false });
  const working = assistantTurnState(
    { content: [{ type: 'reasoning', text: 'x' }, { type: 'tool-call', name: 'interrupt_agent', arguments: '{}' }] },
    1,
    41
  );
  assert.deepEqual(working, { turn: 1, step: 41, hasText: false, hasToolCalls: true });
  const empty = assistantTurnState({ content: [{ type: 'text', text: '   ' }] }, 1, 5);
  assert.equal(empty.hasText, false, 'a csak-whitespace nem válasz');
});

test('a nyilvántartó lejár (TTL) és nem nő a végtelenségig', () => {
  let stamp = 1000;
  const registry = createInterruptRegistry({ ttlMs: 100, max: 2, now: () => stamp });
  registry.record(CHILD_A);
  assert.equal(registry.has(CHILD_A), true);
  stamp += 101;
  assert.equal(registry.has(CHILD_A), false, 'TTL után elfelejti');
  registry.record('a');
  registry.record('b');
  registry.record('c');
  assert.equal(registry.size(), 2, 'max felett a legrégebbit elengedi');
});

test('MÉRT ESET (1/43. lépés): lezárt kör + leállított gyerek közlése → elnyelve', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  registry.record(CHILD_B);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_B)],
    registry,
    turn: 1,
    assistant: ANSWERED
  });
  assert.equal(verdict.suppress, true);
  assert.equal(verdict.reason, 'concluded-turn-notice-only');
  assert.deepEqual(verdict.children, [CHILD_B]);
});

test('MÉRT ESET (1/42. lépés): a kör MÉG dolgozott → a valódi válasz nem veszik el', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_A)],
    registry,
    turn: 1,
    assistant: WORKING
  });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'turn-still-working');
});

test('ha nincs assistant-rekord (pl. plugin később lépett be) → NEM nyeli el', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({ messages: [measuredNotice(CHILD_A)], registry, turn: 1, assistant: undefined });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'no-assistant-record');
});

test('más kör assistant-rekordja esetén NEM nyeli el', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_A)],
    registry,
    turn: 2,
    assistant: ANSWERED
  });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'other-turn');
});

test('a plugin rendszer-kontextusa mellett is elnyeli (az nem valódi input)', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_A), CONTEXT_MESSAGE],
    registry,
    turn: 1,
    assistant: ANSWERED
  });
  assert.equal(verdict.suppress, true);
});

test('valódi felhasználói kérdés mellett NEM nyeli el (nincs információvesztés)', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_A), USER_MESSAGE],
    registry,
    turn: 1,
    assistant: ANSWERED
  });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'real-input-present');
});

test('a NEM a szülő által leállított gyerek jelentése változatlanul megy tovább', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_B)],
    registry,
    turn: 1,
    assistant: ANSWERED
  });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'child-not-interrupted');
  assert.deepEqual(verdict.children, [CHILD_B]);
});

test('közlés nélküli lépés: nincs beavatkozás', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  assert.equal(decidePreStep({ messages: [USER_MESSAGE], registry, turn: 1, assistant: ANSWERED }).reason, 'no-notice');
  assert.equal(decidePreStep({ messages: [], registry, turn: 1, assistant: ANSWERED }).reason, 'no-messages');
  assert.equal(decidePreStep({ messages: undefined, registry }).reason, 'no-messages');
});

test('ismeretlen gyerek-azonosítójú közlésnél NEM nyeli el (biztonságos irány)', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const unknown = {
    role: 'user',
    content: [{ type: 'text', text: 'Background subagent ??? was stopped before it finished.' }],
    source: { kind: 'subagent-settled', form: 'notice' }
  };
  const verdict = decidePreStep({ messages: [unknown], registry, turn: 1, assistant: ANSWERED });
  assert.equal(verdict.reason, 'unknown-child');
});

test('ha nincs válasz-szöveg (üres assistant), NEM nyeli el', () => {
  const registry = createInterruptRegistry();
  registry.record(CHILD_A);
  const verdict = decidePreStep({
    messages: [measuredNotice(CHILD_A)],
    registry,
    turn: 1,
    assistant: { turn: 1, step: 42, hasText: false, hasToolCalls: false }
  });
  assert.equal(verdict.suppress, false);
  assert.equal(verdict.reason, 'no-answer-text');
});

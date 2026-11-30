/**
 * A plugin viselkedése hamis `ctx`-szel (nincs harness): a lezárási közlés
 * tényleg nem indít modell-lépést, ha a kör már lezárt — és VÁLTOZATLANUL
 * továbbmegy minden más esetben (a mért 1/42. lépés valódi válasza nem veszik el).
 *
 * FONTOS: a plugin szándékosan MODUL-szintű nyilvántartót használ (a DSH egy
 * host-processzben futtat minden sessiont), ezért minden teszt SAJÁT session-
 * azonosítóval fut — így a tesztek nem szennyezik egymást.
 *
 * Futtatás: `node plugins/dsh-settlement-guard/test/plugin.test.mjs`
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { apply } from '../lib/index.js';

const dir = mkdtempSync(join(tmpdir(), 'dsh-settlement-guard-'));

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CHILD_A = '54157422-d7e2-41df-87a8-d39d923ac4cf';
const CHILD_B = '4894b917-503a-4f3e-88f2-d4b03ab92201';

/** A DSH tényleges (mért) lezárási közlése. */
function measuredNotice(childId) {
  return {
    role: 'user',
    id: `notice-${childId}`,
    content: [
      { type: 'text', text: `Background subagent ${childId} was stopped before it finished.` },
      { type: 'text', text: 'Its closing message:' },
      { type: 'reasoning', text: 'The terminal tool rejected…' }
    ],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: `Background subagent ${childId} was stopped before it finished.`,
      senderSessionId: childId
    }
  };
}

/** A DSH valódi (mért) interrupt_agent tool-hívása, session-eseményként. */
function interruptEvent(childId, turn = 1, step = 40) {
  return {
    type: 'tool/call',
    time: 1,
    data: { turn, step, name: 'interrupt_agent', arguments: JSON.stringify({ agent_id: childId }) }
  };
}

/** A DSH valódi (mért) assistant-üzenete, session-eseményként. */
function assistantEvent(content, turn = 1, step = 42) {
  return { type: 'assistant/message', time: 2, data: { turn, step, message: { role: 'assistant', content } } };
}

/** A mért 1/42. lépés: a VALÓDI válasz szövege. */
const ANSWER_TEXT = [{ type: 'text', text: 'Végigmentem a kódon és az éles működésen is.' }];
/** A mért 1/41. lépés: a szülő leállítási tool-hívása (a kör MÉG dolgozik). */
const INTERRUPT_CALL = [{ type: 'tool-call', name: 'interrupt_agent', arguments: '{"agent_id":"x"}' }];

/**
 * Hamis ctx: elkapja a regisztrált esemény-figyelőket, és ad egy friss,
 * izolált session-azonosítót.
 */
function setUp(options = {}) {
  const logPath = join(dir, `settlement-guard-${randomUUID()}.log`);
  const sessionId = randomUUID();
  /** @type {Map<string, Function>} */
  const handlers = new Map();
  const ctx = {
    on(event, fn) {
      handlers.set(event, fn);
      return () => handlers.delete(event);
    },
    logger: { info() {}, warn() {} },
    get: () => undefined
  };
  apply(ctx, { logPath, ...options });
  const session = () => ({ id: sessionId });
  const agent = () => ({ session: session() });
  const emit = (event) => handlers.get('session/event')(session(), event);
  const preStep = (messages, answer = { kind: 'enter', messages }, turn = 1, step = 43) =>
    handlers.get('agent/pre-step')(
      { agent: agent(), messages, turn, step, signal: new AbortController().signal },
      () => answer
    );
  return { handlers, logPath, sessionId, session, agent, emit, preStep };
}

function readLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

test('három figyelő beregisztrál (session/event + post-execute + pre-step)', () => {
  const { handlers } = setUp();
  assert.equal(typeof handlers.get('session/event'), 'function');
  assert.equal(typeof handlers.get('tools/post-execute'), 'function');
  assert.equal(typeof handlers.get('agent/pre-step'), 'function');
});

test('MÉRT ESET (1/43. lépés) újrajátszva: a lezárt kör közlése nem indít választ', async () => {
  const { emit, preStep, logPath } = setUp();
  emit(interruptEvent(CHILD_A, 1, 40));
  emit(interruptEvent(CHILD_B, 1, 41));
  emit(assistantEvent(ANSWER_TEXT, 1, 42));

  const decision = await preStep([measuredNotice(CHILD_B)], undefined, 1, 43);

  assert.deepEqual(decision.messages, [], 'a lépés üresen indul → a kör a valódi válasszal zárul');
  const suppress = readLog(logPath).filter((entry) => entry.kind === 'suppress');
  assert.equal(suppress.length, 1);
  assert.deepEqual(suppress[0].children, [CHILD_B]);
  assert.equal(suppress[0].turn, 1);
  assert.equal(suppress[0].step, 43);
  assert.match(String(suppress[0].notices[0].text), /was stopped before it finished/u);
});

test('MÉRT ESET (1/42. lépés): a kör még dolgozott → a VALÓDI válasz lépése nem veszik el', async () => {
  const { emit, preStep, logPath } = setUp();
  emit(interruptEvent(CHILD_A, 1, 40));
  emit(assistantEvent(INTERRUPT_CALL, 1, 41));

  const claimed = { kind: 'enter', messages: [measuredNotice(CHILD_A)] };
  const decision = await preStep(claimed.messages, claimed, 1, 42);

  assert.equal(decision, claimed, 'a lépés változatlanul megy tovább');
  assert.equal(readLog(logPath).filter((entry) => entry.kind === 'suppress').length, 0);
});

test('a magától végző gyerek jelentése VÁLTOZATLANUL megy tovább (delegálás él)', async () => {
  const { emit, preStep } = setUp();
  emit(interruptEvent(CHILD_A, 1, 40));
  emit(assistantEvent(ANSWER_TEXT, 1, 42));
  const claimed = { kind: 'enter', messages: [measuredNotice(CHILD_B)] };
  const decision = await preStep(claimed.messages, claimed, 1, 43);
  assert.equal(decision, claimed);
});

test('valódi felhasználói üzenettel együtt nem nyeli el a közlést', async () => {
  const { emit, preStep, logPath } = setUp();
  emit(interruptEvent(CHILD_A, 1, 40));
  emit(assistantEvent(ANSWER_TEXT, 1, 42));
  const user = { role: 'user', id: 'u1', content: [{ type: 'text', text: 'folytasd' }], source: { kind: 'user' } };
  const claimed = { kind: 'enter', messages: [measuredNotice(CHILD_A), user] };
  const decision = await preStep(claimed.messages, claimed, 1, 43);
  assert.equal(decision, claimed);
  assert.equal(readLog(logPath).filter((entry) => entry.kind === 'suppress').length, 0);
});

test('a reject döntést nem bántja', async () => {
  const { emit, preStep } = setUp();
  emit(interruptEvent(CHILD_A));
  emit(assistantEvent(ANSWER_TEXT));
  const rejected = { kind: 'reject' };
  const decision = await preStep([measuredNotice(CHILD_A)], rejected);
  assert.equal(decision, rejected);
});

test('a `tools/post-execute` tartalék út is rögzíti a leállítást', async () => {
  const { handlers, agent, emit, preStep, logPath } = setUp();
  emit(assistantEvent(ANSWER_TEXT, 1, 42));
  let nextCalled = false;
  const passthrough = { kind: 'accept' };
  const result = await handlers.get('tools/post-execute')(
    { name: 'interrupt_agent', arguments: { agent_id: CHILD_A }, agent: agent() },
    { content: [{ type: 'text', text: `interrupt requested for agent ${CHILD_A}` }] },
    () => {
      nextCalled = true;
      return passthrough;
    }
  );
  assert.equal(nextCalled, true, 'a post-execute láncot mindig továbbengedi');
  assert.equal(result, passthrough);

  const decision = await preStep([measuredNotice(CHILD_A)], undefined, 1, 43);
  assert.deepEqual(decision.messages, []);
  assert.equal(readLog(logPath).filter((entry) => entry.kind === 'interrupt-recorded').length, 1);
});

test('más tool eredménye nem szennyezi a nyilvántartást', async () => {
  const { handlers, agent, emit, preStep } = setUp();
  emit(assistantEvent(ANSWER_TEXT, 1, 42));
  await handlers.get('tools/post-execute')(
    { name: 'subagent', arguments: { prompt: 'x' }, agent: agent() },
    { content: [{ type: 'text', text: 'ok' }] },
    () => ({ kind: 'accept' })
  );
  const claimed = { kind: 'enter', messages: [measuredNotice(CHILD_A)] };
  const decision = await preStep(claimed.messages, claimed, 1, 43);
  assert.equal(decision, claimed);
});

test('az egyik session állapota nem hat a másik session lépésére', async () => {
  const first = setUp();
  const second = setUp();
  first.emit(interruptEvent(CHILD_A));
  first.emit(assistantEvent(ANSWER_TEXT));
  second.emit(assistantEvent(ANSWER_TEXT));
  const claimed = { kind: 'enter', messages: [measuredNotice(CHILD_A)] };
  const decision = await second.preStep(claimed.messages, claimed, 1, 43);
  assert.equal(decision, claimed, 'a nyilvántartás session-önként izolált');
});

test('hibás/hiányos bemenetnél nem omlik össze és nem nyeli el a lépést', async () => {
  const { handlers, preStep } = setUp();
  assert.doesNotThrow(() => handlers.get('session/event')(undefined, undefined));
  assert.doesNotThrow(() => handlers.get('session/event')({}, { type: 'tool/call', data: {} }));
  assert.doesNotThrow(() => handlers.get('session/event')({ id: 's' }, { type: 'assistant/message' }));
  const claimed = { kind: 'enter', messages: [{ role: 'user' }] };
  const decision = await preStep(claimed.messages, claimed);
  assert.equal(decision, claimed);
});

test('enabled: false esetén egyetlen figyelő sem regisztrál (nincs hatás)', () => {
  const { handlers } = setUp({ enabled: false });
  assert.equal(handlers.size, 0);
});

test('logPath nélkül is regisztrál (a napló a DSH-home alá megy)', () => {
  const handlers = new Map();
  const ctx = {
    on(event, fn) {
      handlers.set(event, fn);
      return () => handlers.delete(event);
    },
    logger: { info() {}, warn() {} }
  };
  assert.doesNotThrow(() => apply(ctx, {}));
  assert.equal(typeof handlers.get('agent/pre-step'), 'function');
});

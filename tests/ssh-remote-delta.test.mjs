import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyRemoteDelta, createRemoteTelemetryBridge } from '../lib/ssh-remote.mjs';
import { parseSessionData } from '../lib/session-parser.mjs';
import { usageDashboard } from '../lib/analytics.mjs';

const varint = value => {
  const bytes = [];
  let n = BigInt(value);
  do {
    let b = Number(n & 127n);
    n >>= 7n;
    if (n) b |= 128;
    bytes.push(b);
  } while (n);
  return Buffer.from(bytes);
};
const integer = (n, value) => Buffer.concat([varint(n * 8), varint(value)]);
const bytesField = (n, value) => {
  const buf = Buffer.from(value);
  return Buffer.concat([varint(n * 8 + 2), varint(buf.length), buf]);
};
const concat = (...parts) => Buffer.concat(parts);
const duration = seconds => concat(integer(1, seconds));
const timestamp = seconds => concat(integer(1, seconds));

function seedMultiTurnFixture(appDataDir, id, turnCount) {
  const logsDir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const steps = [];
  for (let i = 0; i < turnCount; i++) {
    const userIdx = i * 2;
    const planIdx = i * 2 + 1;
    const tsUser = new Date(1795309200000 + userIdx * 10000).toISOString();
    const tsPlan = new Date(1795309200000 + planIdx * 10000).toISOString();
    steps.push({
      step_index: userIdx,
      type: 'USER_INPUT',
      created_at: tsUser,
      content: `<USER_REQUEST>Turn ${i} prompt ${'x'.repeat(240)}</USER_REQUEST>`
    });
    steps.push({
      step_index: planIdx,
      type: 'PLANNER_RESPONSE',
      created_at: tsPlan,
      input_tokens: 400 + i,
      cache_read_tokens: 1600,
      output_tokens: 120,
      content: `Turn ${i} answer ${'y'.repeat(240)}`
    });
  }
  writeFileSync(join(logsDir, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  writeFileSync(join(appDataDir, 'brain', id, 'task.md'), '- [x] Seeded fixture\n', 'utf8');

  const dbPath = join(appDataDir, 'conversations', `${id}.db`);
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    const insertGen = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
    const insertStep = db.prepare('INSERT INTO steps(idx, step_type, metadata) VALUES (?, ?, ?)');
    for (let i = 0; i < turnCount; i++) {
      const userIdx = i * 2;
      const planIdx = i * 2 + 1;
      const context = concat(integer(1, 2000 + i * 10), integer(4, 200000), bytesField(3, bytesField(1, concat(bytesField(1, 'Chat Messages'), integer(4, 2000 + i * 10)))));
      const generation = bytesField(1, concat(
        bytesField(4, concat(integer(2, 400 + i), integer(3, 120), integer(5, 1600))),
        bytesField(9, bytesField(10, context)),
        bytesField(11, duration(1)),
        bytesField(12, duration(3)),
        bytesField(19, 'gemini-4-hydrogen')
      ));
      insertGen.run(i, concat(generation, integer(2, planIdx), bytesField(4, `${id}-${i}`)));
      const baseSec = 1795309200 + userIdx * 10;
      insertStep.run(userIdx, 1, concat(bytesField(1, timestamp(baseSec)), bytesField(8, timestamp(baseSec))));
      insertStep.run(planIdx, 2, concat(
        bytesField(1, timestamp(baseSec + 2)),
        bytesField(6, timestamp(baseSec + 3)),
        bytesField(7, timestamp(baseSec + 6)),
        bytesField(8, timestamp(baseSec + 6))
      ));
    }
  } finally {
    db.close();
  }
}

function appendTurnToFixture(appDataDir, id, turnIndex) {
  const logsPath = join(appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const userIdx = turnIndex * 2;
  const planIdx = turnIndex * 2 + 1;
  const tsUser = new Date(1795309200000 + userIdx * 10000).toISOString();
  const tsPlan = new Date(1795309200000 + planIdx * 10000).toISOString();
  const extra = [
    JSON.stringify({ step_index: userIdx, type: 'USER_INPUT', created_at: tsUser, content: `<USER_REQUEST>Turn ${turnIndex} appended</USER_REQUEST>` }),
    JSON.stringify({ step_index: planIdx, type: 'PLANNER_RESPONSE', created_at: tsPlan, input_tokens: 999, cache_read_tokens: 2000, output_tokens: 333, content: `Turn ${turnIndex} answer` })
  ].join('\n') + '\n';
  writeFileSync(logsPath, readFileSync(logsPath, 'utf8') + extra, 'utf8');
}

const WORKER_HARNESS_JS = `
  let buf = "";
  process.stdin.setEncoding("utf8");
  const onBoot = chunk => {
    buf += chunk;
    const idx = buf.indexOf("\\n");
    if (idx < 0) return;
    process.stdin.removeListener("data", onBoot);
    process.stdin.pause();
    const line = buf.slice(0, idx);
    const m = line.match(/exec "\\$NODE" --no-warnings -e '([^']+)'/);
    if (!m) { console.error("bad bootstrap:", line); process.exit(2); }
    new Function("require", m[1])(require);
  };
  process.stdin.on("data", onBoot);
  process.stdin.resume();
`;

function createInstrumentedBridge(userDataDir, appDataDir) {
  const wireFrames = [];
  const bridge = createRemoteTelemetryBridge({
    userDataDir,
    connectTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    spawnProcess: (_command, _args, opts) => {
      const child = spawn(process.execPath, ['--no-warnings', '-e', WORKER_HARNESS_JS], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...opts.env, ANTIGRAVITY_APP_DATA_DIR: appDataDir }
      });
      let lineBuf = '';
      child.stdout.on('data', chunk => {
        lineBuf += String(chunk);
        for (;;) {
          const idx = lineBuf.indexOf('\n');
          if (idx < 0) break;
          const line = lineBuf.slice(0, idx).replace(/\r$/, '');
          lineBuf = lineBuf.slice(idx + 1);
          if (line.startsWith('__AGY_PT__:')) {
            const msg = JSON.parse(line.slice('__AGY_PT__:'.length));
            if (msg.type === 'res') wireFrames.push({ bytes: Buffer.byteLength(line, 'utf8'), result: msg.result });
          }
        }
      });
      return child;
    }
  });
  return { bridge, wireFrames };
}

test('applyRemoteDelta handles splices, scalars, key deletion, duplicates, and rejects invalid frames without mutating base', () => {
  const base = {
    rev: 'r1',
    keep: 'v1',
    obsolete: 'gone',
    items: ['dup', 'dup', 'mid', 'tail']
  };
  const middleEdited = applyRemoteDelta(base, {
    delta: true,
    baseRev: 'r1',
    rev: 'r2',
    set: { keep: 'v2', added: 42 },
    del: ['obsolete'],
    splices: {
      items: { p: 1, s: 1, m: ['changed'] }
    }
  });
  assert.deepEqual(middleEdited, {
    rev: 'r2',
    keep: 'v2',
    added: 42,
    items: ['dup', 'changed', 'tail']
  });
  // Base must remain unmutated
  assert.equal(base.obsolete, 'gone');
  assert.deepEqual(base.items, ['dup', 'dup', 'mid', 'tail']);

  // Pure deletion of duplicated element
  const deleted = applyRemoteDelta(base, {
    delta: true,
    baseRev: 'r1',
    rev: 'r3',
    splices: { items: { p: 1, s: 2, m: [] } }
  });
  assert.deepEqual(deleted.items, ['dup', 'mid', 'tail']);

  // Prepend
  const prepended = applyRemoteDelta(base, {
    delta: true,
    baseRev: 'r1',
    rev: 'r4',
    splices: { items: { p: 0, s: 4, m: ['new0'] } }
  });
  assert.deepEqual(prepended.items, ['new0', 'dup', 'dup', 'mid', 'tail']);

  // Invalid guards
  assert.equal(applyRemoteDelta(null, { delta: true, rev: 'r5' }), null);
  assert.equal(applyRemoteDelta(base, { delta: false, rev: 'r5' }), null);
  assert.equal(applyRemoteDelta(base, { delta: true, rev: 'r5', splices: { items: { p: 3, s: 3, m: [] } } }), null);
  assert.equal(applyRemoteDelta(base, { delta: true, rev: 'r5', splices: { missing: { p: 0, s: 0, m: ['x'] } } }), null);
});

test('worker sends lossless small splice deltas for state tail-append and dashboard incremental updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-delta-'));
  const userDataDir = join(dir, 'userdata');
  const appDataDir = join(dir, 'remote-appdata');
  mkdirSync(userDataDir, { recursive: true });
  const cfgPath = join(userDataDir, 'custom.ssh');
  writeFileSync(cfgPath, 'Host homelab\n');
  writeFileSync(join(userDataDir, 'ssh_windows.json'), JSON.stringify({
    version: 1,
    windows: [{ host: 'homelab', configFile: cfgPath }]
  }));

  seedMultiTurnFixture(appDataDir, 'conv-long', 45);
  seedMultiTurnFixture(appDataDir, 'conv-dash', 35);

  const { bridge, wireFrames } = createInstrumentedBridge(userDataDir, appDataDir);
  try {
    // 1. Initial state (full)
    const state1 = await bridge.state('homelab', { conversationId: 'conv-long' });
    const fullStateFrame = wireFrames.at(-1);
    assert.equal(fullStateFrame.result.delta, undefined);
    assert.equal(state1.turns.length, 45);

    // 2. Unchanged idle poll with knownRev still returns unchanged: true
    const idleState = await bridge.state('homelab', { conversationId: 'conv-long', knownRev: state1.rev });
    assert.deepEqual(idleState, { unchanged: true, rev: state1.rev });

    // 3. Append 1 turn -> state delta must be < 15% of full payload and reconstruct identically
    appendTurnToFixture(appDataDir, 'conv-long', 45);
    const state2 = await bridge.state('homelab', { conversationId: 'conv-long', knownRev: state1.rev });
    const deltaStateFrame = wireFrames.at(-1);
    assert.equal(deltaStateFrame.result.delta, true);
    assert.equal(deltaStateFrame.result.baseRev, state1.rev);
    assert.ok(deltaStateFrame.bytes < fullStateFrame.bytes * 0.15,
      `expected state delta (${deltaStateFrame.bytes}B) < 15% of full (${fullStateFrame.bytes}B)`);

    const expectedState2 = parseSessionData('conv-long', { includeSessions: false, strict: true, appDataDir });
    assert.equal(state2.turns.length, 46);
    assert.deepEqual(state2.turns, expectedState2.turns);
    assert.deepEqual(state2.requests, expectedState2.requests);
    assert.deepEqual(state2.errors, expectedState2.errors);
    assert.deepEqual(state2.telemetry, expectedState2.telemetry);
    assert.deepEqual(state2.contextWindow, expectedState2.contextWindow);

    // 4. Initial dashboard (full) + cached unchanged poll
    const dash1 = await bridge.dashboard('homelab', { force: true });
    const fullDashFrame = wireFrames.at(-1);
    assert.equal(fullDashFrame.result.delta, undefined);
    assert.equal(dash1.totalRequests, 80);
    assert.equal(await bridge.dashboard('homelab'), dash1);

    // 5. Append another conversation -> dashboard delta omits unchanged requests & updates remoteAccountTimeline cleanly
    seedMultiTurnFixture(appDataDir, 'conv-added', 1);
    const timelineDir = join(appDataDir, 'plugin_data', 'agy-powertools');
    mkdirSync(timelineDir, { recursive: true });
    writeFileSync(join(timelineDir, 'account-timeline.json'), JSON.stringify([{ email: 'delta@example.test', sinceMs: Date.now() - 1000 }]));

    const dash2 = await bridge.dashboard('homelab', { force: true });
    const deltaDashFrame = wireFrames.at(-1);
    assert.equal(deltaDashFrame.result.delta, true);
    assert.equal(deltaDashFrame.result.baseRev, dash1.rev);
    assert.ok(deltaDashFrame.bytes < fullDashFrame.bytes * 0.2,
      `expected dashboard delta (${deltaDashFrame.bytes}B) < 20% of full (${fullDashFrame.bytes}B)`);

    const expectedDash2 = usageDashboard(appDataDir, { refreshActive: true });
    assert.equal(dash2.totalRequests, expectedDash2.totalRequests);
    assert.deepEqual(dash2.requests, expectedDash2.requests);
    assert.deepEqual(dash2.errors, expectedDash2.errors);
    assert.deepEqual(dash2.days, expectedDash2.days);
    assert.equal(dash2.remoteAccountTimeline.at(-1).email, 'delta@example.test');
    // Second force call without knownRev (using internal snapshotKey) should now be unchanged returning same ref!
    assert.equal(await bridge.dashboard('homelab', { force: true }), dash2);

    // 6. Concurrent in-flight state calls against the same baseRev both succeed
    const state2IdleA = bridge.state('homelab', { conversationId: 'conv-long' });
    const state2IdleB = bridge.state('homelab', { conversationId: 'conv-long' });
    const [resA, resB] = await Promise.all([state2IdleA, state2IdleB]);
    assert.deepEqual(resA.turns, state2.turns);
    assert.deepEqual(resB.turns, state2.turns);

    // 7. Large change (>60% rewrite) falls back to full payload instead of delta
    seedMultiTurnFixture(appDataDir, 'conv-short', 4);
    await bridge.state('homelab', { conversationId: 'conv-short' });
    seedMultiTurnFixture(appDataDir, 'conv-short', 12);
    const rebuiltState = await bridge.state('homelab', { conversationId: 'conv-short' });
    const fallbackFrame = wireFrames.at(-1);
    assert.equal(fallbackFrame.result.delta, undefined);
    assert.equal(rebuiltState.turns.length, 12);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge self-heals by retrying without deltaBaseRev when worker references an unknown baseRev', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-delta-heal-'));
  const userDataDir = join(dir, 'userdata');
  mkdirSync(userDataDir, { recursive: true });
  const cfgPath = join(userDataDir, 'custom.ssh');
  writeFileSync(cfgPath, 'Host heal\n');
  writeFileSync(join(userDataDir, 'ssh_windows.json'), JSON.stringify({
    version: 1,
    windows: [{ host: 'heal', configFile: cfgPath }]
  }));

  const seenRequests = [];
  const mockWorkerJs = `
    process.stdout.write('__AGY_PT__:{"type":"ready","node":"22.13.0","pid":1}\\n');
    let buf = '';
    let phase = 0;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf('\\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        let result;
        if (phase === 0) {
          phase = 1;
          result = { conversationId: 'c1', turns: [{ stepIndexStart: 0 }], requests: [], errors: [], rev: 'r1' };
        } else if (req.params?.deltaBaseRev) {
          // Simulate stale/unknown baseRev delta frame to trigger self-heal retry
          result = { delta: true, baseRev: 'unknown-rev', rev: 'r2', splices: { turns: { p: 1, s: 0, m: [{ stepIndexStart: 2 }] } } };
        } else {
          result = { conversationId: 'c1', turns: [{ stepIndexStart: 0 }, { stepIndexStart: 2 }], requests: [], errors: [], rev: 'r2', retriedWithoutDelta: true };
        }
        process.stdout.write('__AGY_PT__:' + JSON.stringify({ type: 'res', id: req.id, result }) + '\\n');
      }
    });
  `;

  const bridge = createRemoteTelemetryBridge({
    userDataDir,
    connectTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    spawnProcess: () => {
      const child = spawn(process.execPath, ['--no-warnings', '-e', mockWorkerJs], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (data, ...rest) => {
        const str = String(data).trim();
        if (str.startsWith('{')) seenRequests.push(JSON.parse(str));
        return origWrite(data, ...rest);
      };
      return child;
    }
  });

  try {
    const first = await bridge.state('heal', { conversationId: 'c1' });
    assert.equal(first.rev, 'r1');

    const second = await bridge.state('heal', { conversationId: 'c1' });
    assert.equal(second.rev, 'r2');
    assert.equal(second.turns.length, 2);
    assert.equal(second.retriedWithoutDelta, true);
    // Expected 3 wire requests: initial, delta attempt (with deltaBaseRev: r1), retry (without deltaBaseRev)
    assert.equal(seenRequests.length, 3);
    assert.equal(seenRequests[1].params.deltaBaseRev, 'r1');
    assert.equal(seenRequests[2].params.deltaBaseRev, undefined);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

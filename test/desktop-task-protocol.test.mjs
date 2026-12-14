import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_ID_PATTERN,
  TOOL_NAME_PATTERN,
  candidateSourceDigest,
  canTransition,
  createTaskState,
  isTerminalPhase,
  listJsonFiles,
  mintTaskId,
  pidAlive,
  projectTaskState,
  readJson,
  readReady,
  taskChannelPaths,
  transitionTaskState,
  validateApproval,
  validateTaskRequest,
  validateTaskState,
  writeJson,
} from '../lib/desktop-task-protocol.js';
import { normalizeCanaryVerification } from '../lib/canary-verification.js';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-task-protocol-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function validPlan() {
  return {
    proposal: {
      why: 'The owner asked for a deterministic read-only text statistics tool.',
      target: 'plugin:text-stats',
      impactScope: ['isolated-acceptance'],
      successMetrics: ['both sample calls return the expected counts'],
    },
    composition: {
      name: 'text-stats',
      purpose: 'Read-only text statistics; no filesystem, network, or process access',
      code: { host: 'return { name: "text-stats", inject: ["tools"], apply() {} };' },
    },
    verification: {
      targetTool: 'text_stats',
      observations: 2,
      samples: [
        { label: 'letters', tool: 'text_stats', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
        { label: 'lines', tool: 'text_stats', arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
      ],
    },
    requestedTargetProfiles: ['acp'],
  };
}

function validRequest(overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: mintTaskId(),
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp', sessionId: 'session-1' },
    plan: validPlan(),
    cwd: os.tmpdir(),
    ...overrides,
  };
}

test('task ids and candidate digests are stable and bounded', () => {
  const id = mintTaskId(1, 'deadbeef');
  assert.match(id, TASK_ID_PATTERN);
  assert.equal(mintTaskId(1, 'deadbeef'), id);
  assert.notEqual(mintTaskId(1, 'cafebabe'), id);
  assert.equal(candidateSourceDigest('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.throws(() => candidateSourceDigest(1));
});

test('channel paths live under one DSH_HOME evolution storage', () => {
  const paths = taskChannelPaths('/tmp/home');
  assert.equal(paths.root, '/tmp/home/storages/evolution/desktop-tasks');
  assert.equal(paths.ready, '/tmp/home/storages/evolution/desktop-tasks/host.json');
  assert.equal(paths.inbox, '/tmp/home/storages/evolution/desktop-tasks/inbox');
  assert.equal(paths.state, '/tmp/home/storages/evolution/desktop-tasks/state');
  assert.equal(paths.approvals, '/tmp/home/storages/evolution/desktop-tasks/approvals');
  assert.equal(paths.claims, '/tmp/home/storages/evolution/desktop-tasks/claims');
});

test('a valid request is accepted and normalized plan shapes are preserved', () => {
  const request = validRequest();
  const result = validateTaskRequest(request);
  assert.equal(result.ok, true, result.issues?.join(', '));
  assert.deepEqual(result.value, request);
});

test('request validation rejects unknown, unbounded, and malformed fields', () => {
  const cases = [
    { ...validRequest(), extra: true },
    { ...validRequest(), schemaVersion: 2 },
    { ...validRequest(), protocol: 2 },
    { ...validRequest(), taskId: '../escape' },
    { ...validRequest(), createdAt: 'not-a-date' },
    { ...validRequest(), cwd: 'relative/path' },
    { ...validRequest(), requester: { profile: 'web' } },
    { ...validRequest(), requester: { profile: 'acp', sessionId: '' } },
  ];
  for (const value of cases) assert.equal(validateTaskRequest(value).ok, false);

  const badPlan = (mutate) => {
    const request = validRequest();
    const plan = structuredClone(request.plan);
    mutate(plan);
    return { ...request, plan };
  };
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.composition.code.host = ''; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.composition.code.host = 'x'.repeat(49 * 1024); })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.samples = []; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { delete plan.verification.samples[0].expected; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.samples[0].expected = new Date(); })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.samples[0].arguments = { value: 1n }; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.observations = 0; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.samples[0].tool = 'evolution_promote'; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.verification.targetTool = 'evolution_trial'; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.requestedTargetProfiles = ['desktop']; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.requestedTargetProfiles = ['acp', 'acp']; })).ok, false);
  assert.equal(validateTaskRequest(badPlan((plan) => { plan.proposal.why = 7; })).ok, false);
});

test('a colon-named tool stays refused by the request validator', () => {
  // The protocol validates a request's *input* names, so a colon stays out even
  // though the official tool registry accepts one: this side is deliberately
  // stricter than the PTC refusal bridge (`lib/ptc-transport.js`), which matches
  // names that are already registered. Widening this rule would let a plan name
  // a tool the canary descriptor and the client's confirm path were never
  // checked against; merging the two rules is what once dropped the `run_code`
  // fallback for a registered colon tool.
  assert.equal(TOOL_NAME_PATTERN.test('tool:name'), false);
  assert.equal(TOOL_NAME_PATTERN.test('team:policy'), false);
  assert.equal(TOOL_NAME_PATTERN.test('_text_stats'), true, 'the protocol does accept a leading underscore');

  const badPlan = (mutate) => {
    const request = validRequest();
    const plan = structuredClone(request.plan);
    mutate(plan);
    return { ...request, plan };
  };
  const targetTool = validateTaskRequest(badPlan((plan) => { plan.verification.targetTool = 'tool:name'; }));
  assert.equal(targetTool.ok, false);
  assert.match(targetTool.issues.join(', '), /plan\.verification\.targetTool is invalid/);
  const sampleTool = validateTaskRequest(badPlan((plan) => { plan.verification.samples[0].tool = 'tool:name'; }));
  assert.equal(sampleTool.ok, false);
  assert.match(sampleTool.issues.join(', '), /\.tool is invalid/);
  const workloadStep = validateTaskRequest(badPlan((plan) => {
    plan.verification.workload = {
      kind: 'workflow', id: 'workflow-1', repetitions: 1,
      steps: [{ name: 'tool:name', role: 'target', candidateName: 'text_stats', arguments: {}, expected: { characters: 3 } }],
    };
  }));
  assert.equal(workloadStep.ok, false);
  assert.match(workloadStep.issues.join(', '), /workload tool name is invalid/);
  // The same request with a protocol-shaped name is accepted, so the cases above
  // fail on the name and nothing else.
  const accepted = validateTaskRequest(badPlan((plan) => {
    plan.verification.workload = {
      kind: 'workflow', id: 'workflow-1', repetitions: 1,
      steps: [{ name: 'text_stats', role: 'target', candidateName: 'text_stats', arguments: {}, expected: { characters: 3 } }],
    };
  }));
  assert.equal(accepted.ok, true, accepted.issues?.join(', '));
});

test('phase transitions are closed and terminal phases never move', () => {
  for (const phase of ['stable', 'failed', 'interrupted', 'cancelled']) assert.equal(isTerminalPhase(phase), true);
  assert.equal(isTerminalPhase('running'), false);
  assert.equal(canTransition('accepted', 'running'), true);
  assert.equal(canTransition('running', 'awaiting-owner-confirmation'), true);
  assert.equal(canTransition('awaiting-owner-confirmation', 'promoting'), true);
  assert.equal(canTransition('promoting', 'canary-observing'), true);
  assert.equal(canTransition('canary-observing', 'stable'), true);
  assert.equal(canTransition('accepted', 'stable'), false);
  assert.equal(canTransition('stable', 'running'), false);
  assert.equal(canTransition('failed', 'failed'), false);

  const initial = createTaskState({ taskId: mintTaskId(), host: { instanceId: 'host-1' } });
  const running = transitionTaskState(initial, 'running');
  assert.equal(running.phase, 'running');
  assert.equal(initial.phase, 'accepted', 'transition returns a new object');
  assert.throws(() => transitionTaskState(initial, 'stable'), /illegal task phase transition/);
  assert.throws(() => transitionTaskState(initial, 'bogus'), /unknown phase/);
});

test('state validation rejects malformed documents', () => {
  const state = createTaskState({ taskId: mintTaskId() });
  assert.equal(validateTaskState(state).ok, true);
  assert.equal(validateTaskState({ ...state, phase: 'nope' }).ok, false);
  assert.equal(validateTaskState({ ...state, taskId: 'a/b' }).ok, false);
  assert.equal(validateTaskState(null).ok, false);
});

test('approval validation enforces the bound identity and explicit confirmation', () => {
  const approval = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: mintTaskId(),
    experimentId: 'exp-1',
    sourceSha256: candidateSourceDigest('candidate'),
    confirmation: true,
    confirmationText: '用户已明确确认晋升该候选。',
    targetProfiles: ['acp'],
    confirmedAt: new Date().toISOString(),
  };
  assert.equal(validateApproval(approval).ok, true);
  assert.equal(validateApproval({ ...approval, confirmation: false }).ok, false);
  assert.equal(validateApproval({ ...approval, confirmation: 'yes' }).ok, false);
  assert.equal(validateApproval({ ...approval, confirmationText: '' }).ok, false);
  assert.equal(validateApproval({ ...approval, experimentId: '../x' }).ok, false);
  assert.equal(validateApproval({ ...approval, sourceSha256: 'abc' }).ok, false);
  assert.equal(validateApproval({ ...approval, targetProfiles: ['acp', 'acp'] }).ok, false);
  assert.equal(validateApproval({ ...approval, targetProfiles: ['desktop'] }).ok, false);
  assert.equal(validateApproval({ ...approval, unexpected: 1 }).ok, false);
  assert.equal(validateApproval({ ...approval, confirmedAt: 'later' }).ok, false);
});

test('atomic json helpers round-trip and report missing documents as null', async (t) => {
  const home = temporary(t);
  const paths = taskChannelPaths(home);
  assert.equal(await readJson(path.join(paths.inbox, 'missing.json')), null);
  assert.deepEqual(await listJsonFiles(paths.inbox), []);
  await writeJson(path.join(paths.inbox, 'a.json'), { ok: 1 });
  await writeJson(path.join(paths.inbox, 'b.json'), { ok: 2 });
  assert.deepEqual(await listJsonFiles(paths.inbox), [
    path.join(paths.inbox, 'a.json'),
    path.join(paths.inbox, 'b.json'),
  ]);
  assert.deepEqual(await readJson(path.join(paths.inbox, 'a.json')), { ok: 1 });
  if (process.platform !== 'win32') {
    const mode = fs.statSync(path.join(paths.inbox, 'a.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test('ready documents require a live pid and the matching protocol', async (t) => {
  const home = temporary(t);
  const paths = taskChannelPaths(home);
  assert.equal(await readReady(home), null);
  await writeJson(paths.ready, {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    instanceId: 'instance-1',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: { dsh: '0.2.2-rc.1', cordis: '4.1.0', node: process.versions.node },
    profile: 'desktop',
  });
  const ready = await readReady(home);
  assert.equal(ready.instanceId, 'instance-1');
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(2 ** 30), false);
  assert.equal(pidAlive('123'), false);

  await writeJson(paths.ready, { ...ready, protocol: 99 });
  assert.equal(await readReady(home), null);
});

test('the client projection stays bounded and never leaks host paths', () => {
  const state = {
    ...createTaskState({ taskId: mintTaskId() }),
    phase: 'awaiting-owner-confirmation',
    experimentId: 'exp-1',
    candidateSourceSha256: candidateSourceDigest('candidate'),
    gates: { benefit: true, measured: true, repeatable: true, regression: true, reversibility: true, cleanup: true, noOrphans: true, runtimeRecovery: true, eligible: true, extra: 'nope' },
    decision: { kind: 'benefit', eligible: true, reasons: ['r1'], secret: 'x' },
    requestedTargetProfiles: ['web', 'invalid'],
    error: { code: 'E_X', message: 'm'.repeat(900) },
    result: { summary: 's', stable: false, observations: 2 },
    host: { path: '/Users/private' },
  };
  const projected = projectTaskState(state);
  assert.equal(projected.phase, 'awaiting-owner-confirmation');
  assert.equal(projected.terminal, false);
  assert.equal(projected.error.message.length, 500);
  assert.equal(projected.host, undefined);
  assert.equal(projected.gates.eligible, true);
  assert.equal(projected.gates.extra, undefined);
  assert.equal(projected.decision.secret, undefined);
  assert.equal(projected.taskId, state.taskId);
  assert.deepEqual(projected.requestedTargetProfiles, ['web', 'invalid']);
  assert.equal(projectTaskState(null), null);
});

test('optional proposal strategy and rootCause are accepted with bounds', () => {
  const withBoth = validRequest();
  withBoth.plan.proposal.strategy = 'fix:timeout-retry';
  withBoth.plan.proposal.rootCause = 'the retry counter resets before the observation is persisted';
  assert.deepEqual(validateTaskRequest(withBoth), { ok: true, value: withBoth });

  const onlyRootCause = validRequest();
  onlyRootCause.plan.proposal.rootCause = 'a dropped listener leaves the probe waiting';
  assert.equal(validateTaskRequest(onlyRootCause).ok, true);

  const atBounds = validRequest();
  atBounds.plan.proposal.strategy = 's'.repeat(4096);
  atBounds.plan.proposal.rootCause = 'r'.repeat(2000);
  assert.equal(validateTaskRequest(atBounds).ok, true);

  // Existing documents without the optional fields stay valid.
  const legacy = validRequest();
  assert.equal(validateTaskRequest(legacy).ok, true);
  assert.equal(Object.hasOwn(legacy.plan.proposal, 'strategy'), false);
  assert.equal(Object.hasOwn(legacy.plan.proposal, 'rootCause'), false);

  const badProposal = (mutate) => {
    const request = validRequest();
    mutate(request.plan.proposal);
    return request;
  };
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.strategy = 7; })).ok, false);
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.strategy = ''; })).ok, false);
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.strategy = 's'.repeat(4097); })).ok, false);
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.rootCause = ['not', 'text']; })).ok, false);
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.rootCause = ''; })).ok, false);
  assert.equal(validateTaskRequest(badProposal((proposal) => { proposal.rootCause = 'r'.repeat(2001); })).ok, false);
  // Unknown fields remain rejected even next to the new optional ones.
  assert.equal(validateTaskRequest(badProposal((proposal) => {
    proposal.strategy = 'fix:timeout-retry';
    proposal.evidence = 'unexpected';
  })).ok, false);
});

test('E8: repair mode is declared on the plan and only relaxes context-policy workload rules', () => {
  function contextPolicyRequest() {
    const host = 'return { name: "ctx", inject: ["tools"], apply() {} };';
    return {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId: mintTaskId(),
      createdAt: new Date().toISOString(),
      requester: { profile: 'acp' },
      plan: {
        proposal: {
          why: 'w', target: 'plugin:ctx', impactScope: ['s'], successMetrics: ['m'],
          improvement: 'context-policy', benefitModel: { kind: 'workflow' },
        },
        composition: { name: 'ctx', purpose: 'p', code: { host } },
        verification: {
          observations: 2,
          task: { id: 't1', prompt: 'do thing', expect: 'ok', runs: 3 },
          functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected: 'ok' },
        },
        requestedTargetProfiles: ['acp'],
      },
    };
  }

  // repair + context-policy + workload (target without candidateName, has control,
  // functionalCheck, task.runs) is accepted.
  {
    const req = contextPolicyRequest();
    req.plan.verification.task.mode = 'repair';
    req.plan.verification.task.runs = 5;
    req.plan.verification.workload = {
      kind: 'workflow',
      id: 'wf-1',
      repetitions: 5,
      steps: [
        { name: 'read', role: 'target', arguments: { path: '/tmp/x' }, expected: 'ok' },
        { name: 'glob', role: 'control', arguments: { pattern: '*.ts' }, expected: ['a.ts'] },
      ],
    };
    const result = validateTaskRequest(req);
    assert.equal(result.ok, true, result.issues?.join(', '));
  }

  // repair missing workload is rejected.
  {
    const req = contextPolicyRequest();
    req.plan.verification.task.mode = 'repair';
    const result = validateTaskRequest(req);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.includes('workload')));
  }

  // mode: 'speed' is rejected.
  {
    const req = contextPolicyRequest();
    req.plan.verification.task.mode = 'speed';
    const result = validateTaskRequest(req);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.includes('mode')));
  }

  // repair with repetitions !== 5 is rejected.
  {
    const req = contextPolicyRequest();
    req.plan.verification.task.mode = 'repair';
    req.plan.verification.workload = {
      kind: 'workflow', id: 'wf-1', repetitions: 4,
      steps: [{ name: 'read', role: 'target', arguments: { path: '/tmp/x' }, expected: 'ok' }],
    };
    const result = validateTaskRequest(req);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.includes('five workload repetitions')));
  }

  // efficiency + context-policy + workload is still rejected.
  {
    const req = contextPolicyRequest();
    req.plan.verification.task.mode = 'efficiency';
    req.plan.verification.workload = {
      kind: 'workflow', id: 'wf-1', repetitions: 5,
      steps: [{ name: 'read', role: 'target', arguments: { path: '/tmp/x' }, expected: 'ok' }],
    };
    const result = validateTaskRequest(req);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.includes('task evidence, not a paired tool workload')));
  }

  // repair + tool + target.candidateName mismatch is still rejected.
  {
    const req = validRequest();
    req.plan.verification.task = { id: 't1', prompt: 'p', expect: 'e', runs: 5, mode: 'repair' };
    req.plan.verification.workload = {
      kind: 'workflow', id: 'wf-1', repetitions: 5,
      steps: [{
        name: req.plan.verification.targetTool,
        candidateName: 'wrong_candidate',
        role: 'target',
        arguments: { text: 'abc' },
        expected: { characters: 3, lines: 1 },
      }],
    };
    const result = validateTaskRequest(req);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.includes('candidateName must match verification.targetTool')));
  }
});

// The host turns a declared functional check into the durable canary
// obligation, and the canary binding cannot normalize a descriptor deeper than
// its own bound. While validation was looser, such a plan passed the request
// check and was then dropped from the durable descriptor: the declared check
// never became an obligation, so "installed is not effective" lost the evidence
// a restart needs. Validation must refuse exactly what the binding refuses.
test('C3: a functional check the canary binding cannot hold is refused at validation', () => {
  const nested = (depth) => {
    let value = 'leaf';
    for (let index = 0; index < depth; index += 1) value = [value];
    return value;
  };
  function contextPolicyRequest(expected) {
    return {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId: mintTaskId(),
      createdAt: new Date().toISOString(),
      requester: { profile: 'acp' },
      plan: {
        proposal: {
          why: 'w', target: 'plugin:ctx', impactScope: ['s'], successMetrics: ['m'],
          improvement: 'context-policy', benefitModel: { kind: 'workflow' },
        },
        composition: { name: 'ctx', purpose: 'p', code: { host: 'return { name: "ctx", inject: ["tools"], apply() {} };' } },
        verification: {
          observations: 2,
          task: { id: 't1', prompt: 'do thing', expect: 'ok', runs: 3 },
          functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected },
        },
        requestedTargetProfiles: ['acp'],
      },
    };
  }
  const bindable = (expected) => normalizeCanaryVerification({
    tool: 'read', arguments: { path: '/tmp/x' }, expected, observations: 2,
  });

  // The deepest descriptor the binding can hold still validates.
  assert.notEqual(bindable(nested(23)), null, 'the binding holds depth 23');
  const accepted = validateTaskRequest(contextPolicyRequest(nested(23)));
  assert.equal(accepted.ok, true, accepted.issues?.join(', '));

  // One level deeper cannot be bound, so it must not pass validation either.
  assert.equal(bindable(nested(24)), null, 'the binding rejects depth 24');
  const rejected = validateTaskRequest(contextPolicyRequest(nested(24)));
  assert.equal(rejected.ok, false, 'a descriptor that cannot be bound must not pass validation');
  assert.ok(rejected.issues.some((issue) => issue.includes('functionalCheck.expected')), rejected.issues.join(', '));
});

// The same bound governs `functionalCheck.arguments`, and it must be pinned
// there too: a deep value in the arguments is what a context policy is usually
// *about* (a nested request body), and a test that only nests `expected` leaves
// the field the plan actually varies unpinned. Depth is counted from the check's
// `arguments` object, so a value at `arguments.path` starts at depth 1: the
// binding holds 22 nested arrays (leaf at depth 23) and refuses 23 (leaf at 24).
test('C3-a: a functional check whose arguments the canary binding cannot hold is refused at validation', () => {
  const nested = (depth) => {
    let value = 'leaf';
    for (let index = 0; index < depth; index += 1) value = [value];
    return value;
  };
  const request = (args) => ({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: mintTaskId(),
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: {
      proposal: {
        why: 'w', target: 'plugin:ctx', impactScope: ['s'], successMetrics: ['m'],
        improvement: 'context-policy', benefitModel: { kind: 'workflow' },
      },
      composition: { name: 'ctx', purpose: 'p', code: { host: 'return { name: "ctx", inject: ["tools"], apply() {} };' } },
      verification: {
        observations: 2,
        task: { id: 't1', prompt: 'do thing', expect: 'ok', runs: 3 },
        functionalCheck: { tool: 'read', arguments: args, expected: { transformed: true } },
      },
      requestedTargetProfiles: ['acp'],
    },
  });
  const bindable = (args) => normalizeCanaryVerification({
    tool: 'read', arguments: args, expected: { transformed: true }, observations: 2,
  });

  for (const [depth, accepted] of [[22, true], [23, false], [24, false]]) {
    const args = { path: nested(depth) };
    const binding = bindable(args) !== null;
    const validation = validateTaskRequest(request(args));
    assert.equal(binding, accepted, `the canary binding ${accepted ? 'holds' : 'refuses'} ${depth} nested arrays under arguments.path`);
    assert.equal(validation.ok, binding,
      `${depth} nested arrays under arguments.path: validation says ${validation.ok}, the binding says ${binding} (${validation.issues?.join(', ')})`);
    if (!accepted) {
      assert.ok(validation.issues.some((issue) => issue.includes('functionalCheck.arguments')),
        `the refusal must name the arguments field: ${validation.issues.join(', ')}`);
    }
  }
  // The boundary is one level, on this field too: 22 nests in `arguments.path`
  // and 23 nests in `expected` are the same depth, and both are held.
  assert.notEqual(bindable({ path: nested(22) }), null);
  assert.notEqual(normalizeCanaryVerification({ tool: 'read', arguments: {}, expected: nested(23), observations: 2 }), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_ID_PATTERN,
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
  readTaskClaim,
  taskChannelPaths,
  transitionTaskState,
  validateApproval,
  validateTaskRequest,
  validateTaskState,
  writeJson,
} from '../lib/desktop-task-protocol.js';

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

test('task claims expose only complete, valid host identities', async (t) => {
  const home = temporary(t);
  const paths = taskChannelPaths(home);
  const taskId = mintTaskId();
  assert.equal(await readTaskClaim(home, taskId), null);
  await writeJson(path.join(paths.claims, `${taskId}.lock`), {
    pid: process.pid,
    instanceId: 'owner-instance',
    at: new Date().toISOString(),
    request: `${taskId}.json`,
  });
  const claim = await readTaskClaim(home, taskId);
  assert.equal(claim.instanceId, 'owner-instance');
  assert.equal(claim.pid, process.pid);

  for (const invalid of [
    { pid: process.pid },
    { instanceId: 'owner-instance' },
    { pid: 0, instanceId: 'owner-instance' },
    { pid: '123', instanceId: 'owner-instance' },
    { pid: process.pid, instanceId: '' },
    [],
    null,
  ]) {
    await writeJson(path.join(paths.claims, `${taskId}.lock`), invalid);
    assert.equal(await readTaskClaim(home, taskId), null);
  }
  await fs.promises.writeFile(path.join(paths.claims, `${taskId}.lock`), '{not json', 'utf8');
  assert.equal(await readTaskClaim(home, taskId), null);
  assert.equal(await readTaskClaim(home, '../escape'), null);
});

test('the client projection keeps multi-check functional results bounded', () => {
  const state = {
    ...createTaskState({ taskId: mintTaskId() }),
    phase: 'canary-observing',
    functionalCheck: {
      baseline: [{ label: 'baseline #1', tool: 'read', present: true, matched: false, resultSha256: 'a'.repeat(64), resultCharacters: 10 }],
      trial: [{ label: 'trial #1', tool: 'read', present: true, matched: true, resultSha256: 'b'.repeat(64), resultCharacters: 12 }],
      canary: [[
        { label: 'canary-1 #1', tool: 'read', present: true, matched: true, resultSha256: 'c'.repeat(64), resultCharacters: 12 },
        { label: 'canary-1 #2', tool: 'read', present: true, matched: false, resultSha256: 'd'.repeat(64), resultCharacters: 100, secret: 'hidden' },
      ]],
    },
  };
  const projected = projectTaskState(state);
  assert.equal(projected.functionalCheck.canary.length, 1);
  assert.equal(projected.functionalCheck.canary[0].length, 2);
  assert.equal(projected.functionalCheck.canary[0][1].matched, false);
  assert.equal(Object.hasOwn(projected.functionalCheck.canary[0][1], 'secret'), false);
  assert.equal(projected.functionalCheck.trial[0].resultCharacters, 12);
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

test('task verification descriptors the host canary normalizer rejects are refused before task creation', () => {
  const host = 'return { name: "ctx", inject: ["tools"], apply() {} };';
  const base = () => ({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: mintTaskId(),
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: {
      proposal: { why: 'w', target: 'plugin:ctx', impactScope: ['s'], successMetrics: ['m'] },
      composition: { name: 'ctx', purpose: 'p', code: { host } },
      verification: {
        observations: 2,
        targetTool: 'ctx',
        samples: [{ label: 's', tool: 'ctx', arguments: {}, expected: 'ok' }],
      },
      requestedTargetProfiles: ['acp'],
    },
  });
  const deep = (depth) => (depth === 0 ? 'x' : { a: deep(depth - 1) });
  const cases = [];
  {
    const request = base();
    request.plan.verification.samples[0].arguments = 5;
    cases.push(['sample arguments must be a record', request]);
  }
  {
    const request = base();
    request.plan.verification.samples[0].expected = 'x'.repeat(40000);
    cases.push(['sample expected text bound', request]);
  }
  {
    const request = base();
    request.plan.verification.workload = {
      kind: 'workflow', id: 'wf-1', repetitions: 1,
      steps: [{ name: 'ctx', candidateName: 'ctx', role: 'target', arguments: {}, expected: deep(19) }],
    };
    cases.push(['workload expected depth', request]);
  }
  {
    const request = base();
    request.plan.proposal.improvement = 'context-policy';
    request.plan.proposal.benefitModel = { kind: 'workflow' };
    request.plan.verification = {
      observations: 2,
      task: { id: 't1', prompt: 'p', expect: 'e', runs: 3 },
      functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected: deep(24) },
    };
    cases.push(['functional check expected depth', request]);
  }
  for (const [label, request] of cases) {
    const result = validateTaskRequest(request);
    assert.equal(result.ok, false, label);
    assert.ok(result.issues.some((issue) => issue.includes('canary verification descriptor')), `${label}: ${result.issues.join('; ')}`);
  }
});

test('task prompt and expect are validated after trimming surrounding whitespace', () => {
  const host = 'return { name: "ctx", inject: ["tools"], apply() {} };';
  const requestFor = (prompt, expect) => ({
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
        task: { id: 'count-letters', prompt, expect, runs: 3 },
        functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected: 'ok' },
      },
      requestedTargetProfiles: ['acp'],
    },
  });
  for (const [prompt, expect] of [
    ['Count letters.', '3'],
    ['Count letters.\n', '3'],
    ['  Count letters.  ', ' 3 '],
    ['\r\nCount letters.\r\n', '\t3\r\n'],
  ]) {
    const result = validateTaskRequest(requestFor(prompt, expect));
    assert.equal(result.ok, true, `${JSON.stringify(prompt)} / ${JSON.stringify(expect)}: ${(result.issues ?? []).join('; ')}`);
  }
  const promptAtLimit = ` ${'a'.repeat(1998)} `;
  const expectAtLimit = ` ${'e'.repeat(498)} `;
  assert.equal(promptAtLimit.length, 2000);
  assert.equal(expectAtLimit.length, 500);
  const atLimit = validateTaskRequest(requestFor(promptAtLimit, expectAtLimit));
  assert.equal(atLimit.ok, true, `raw limit must stay accepted: ${(atLimit.issues ?? []).join('; ')}`);
  const promptOverLimit = ` ${'a'.repeat(1999)} `;
  const expectOverLimit = ` ${'e'.repeat(499)} `;
  assert.equal(promptOverLimit.length, 2001);
  assert.equal(expectOverLimit.length, 501);
  for (const [field, prompt, expect, atMost] of [
    ['prompt', promptOverLimit, '3', 2000],
    ['expect', 'Count letters.', expectOverLimit, 500],
  ]) {
    const result = validateTaskRequest(requestFor(prompt, expect));
    assert.equal(result.ok, false, `raw over-limit ${field} must be rejected even when trimmed text fits`);
    assert.ok(result.issues.some((issue) => issue.includes(`task.${field}`) && issue.includes(`must be at most ${atMost} characters`)),
      `expected an over-limit ${field} issue, got ${result.issues.join('; ')}`);
  }
  for (const [field, prompt, expect] of [
    ['prompt', ' \n\t\r ', '3'],
    ['expect', 'Count letters.', ' \r\n\t '],
  ]) {
    const result = validateTaskRequest(requestFor(prompt, expect));
    assert.equal(result.ok, false, `whitespace-only ${field} must be rejected`);
    assert.ok(result.issues.some((issue) => issue.includes(`task.${field}`) && issue.includes('must not be empty')),
      `expected an empty-${field} issue, got ${result.issues.join('; ')}`);
  }
});

test('task expect must normalize through parseExpectTokens to at least one expected value', () => {
  const host = 'return { name: "ctx", inject: ["tools"], apply() {} };';
  const requestFor = (expect, answers) => ({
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
        task: {
          id: 'count-letters', prompt: 'Count letters.', expect, runs: 3,
          ...(answers === undefined ? {} : { answers }),
        },
        functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected: 'ok' },
      },
      requestedTargetProfiles: ['acp'],
    },
  });
  for (const expect of ['[]', '[123]', '  []  ', '[""]']) {
    const result = validateTaskRequest(requestFor(expect));
    assert.equal(result.ok, false, JSON.stringify(expect));
    assert.ok(result.issues.some((issue) => issue.includes('plan.verification.task.expect')),
      `${JSON.stringify(expect)} must point at plan.verification.task.expect: ${result.issues.join('; ')}`);
  }
  for (const [expect, answers] of [
    ['Count letters.', undefined],
    ['["alpha","beta"]', undefined],
    ['["alpha","beta"]', { 'a.txt': 'alpha', 'b.txt': 'beta' }],
    [' "alpha" ', undefined],
  ]) {
    const result = validateTaskRequest(requestFor(expect, answers));
    assert.equal(result.ok, true, `${JSON.stringify(expect)} / ${JSON.stringify(answers)}: ${(result.issues ?? []).join('; ')}`);
  }
});

test('the client projection carries a bounded publication reason and never guesses profiles', () => {
  const base = createTaskState({ taskId: mintTaskId() });
  const legacy = projectTaskState({
    ...base,
    publication: {
      id: 'evolution-promoted-abc123abc123',
      pluginName: 'dsh-evolution-promoted-abc123abc123',
      status: 'published',
      sourceSha256: 'a'.repeat(64),
      approvedProfiles: ['acp'],
    },
  });
  assert.equal(legacy.publication.status, 'published');
  assert.equal(legacy.publication.id, 'evolution-promoted-abc123abc123');
  assert.equal(legacy.publication.pluginName, 'dsh-evolution-promoted-abc123abc123');
  assert.equal(legacy.publication.sourceSha256, 'a'.repeat(64));
  assert.deepEqual(legacy.publication.approvedProfiles, ['acp']);
  assert.equal(legacy.publication.reason, null, 'a legacy publication without reason projects null');

  const unknown = projectTaskState({
    ...base,
    publication: {
      id: null,
      pluginName: null,
      status: 'unknown',
      sourceSha256: null,
      approvedProfiles: ['acp'],
      reason: 'r'.repeat(100),
    },
  });
  assert.equal(unknown.publication.status, 'unknown');
  assert.equal(unknown.publication.reason, 'r'.repeat(64));
  assert.deepEqual(unknown.publication.approvedProfiles, [], 'unknown must not project guessed profiles');

  const desktopOnly = projectTaskState({
    ...base,
    publication: {
      id: null,
      pluginName: null,
      status: 'desktop-only',
      sourceSha256: null,
      approvedProfiles: ['web'],
      reason: 'desktop-only',
    },
  });
  assert.equal(desktopOnly.publication.reason, 'desktop-only');
  assert.deepEqual(desktopOnly.publication.approvedProfiles, []);

  const notPublished = projectTaskState({
    ...base,
    publication: {
      id: null,
      pluginName: null,
      status: 'not-published',
      sourceSha256: null,
      approvedProfiles: ['web'],
      reason: 42,
    },
  });
  assert.equal(notPublished.publication.reason, null, 'a non-string reason projects null');
  assert.deepEqual(notPublished.publication.approvedProfiles, []);

  const nulled = projectTaskState({ ...base, publication: null });
  assert.equal(nulled.publication, null, 'an old state without publication stays null');
});

test('E: a client half in composition.code is rejected by name instead of silently dropped', () => {
  const request = validRequest();
  request.plan.composition.code.client = 'return { name: "client-half" };';
  const result = validateTaskRequest(request);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.includes('plan.composition.code.client')),
    `the rejection must name the dropped field: ${result.issues.join('; ')}`);
  // Host-only plans keep their existing acceptance.
  assert.equal(validateTaskRequest(validRequest()).ok, true);
});

test('G: benefitModel accepts only kind and a bounded metric, rejecting unknown fields', () => {
  const withModel = (benefitModel) => {
    const request = validRequest();
    request.plan.proposal.benefitModel = benefitModel;
    return validateTaskRequest(request);
  };
  assert.equal(withModel({ kind: 'workflow' }).ok, true);
  assert.equal(withModel({ kind: 'workflow', metric: 'failureRate' }).ok, true);
  assert.equal(withModel({ kind: 'capability', metric: 'm'.repeat(1) }).ok, true);
  assert.equal(withModel({ kind: 'workflow', metric: '' }).ok, false);
  assert.equal(withModel({ kind: 'workflow', metric: 'm'.repeat(81) }).ok, false);
  assert.equal(withModel({ kind: 'workflow', metric: 7 }).ok, false);
  assert.equal(withModel({ kind: 'workflow', extra: 'x' }).ok, false);
  assert.equal(withModel({ kind: 'other' }).ok, false);
});

test('M: requester fields and approval targetProfiles are closed and non-empty', () => {
  const extraRequester = validRequest();
  extraRequester.requester = { profile: 'acp', sessionId: 'session-1', role: 'owner' };
  const requesterResult = validateTaskRequest(extraRequester);
  assert.equal(requesterResult.ok, false);
  assert.ok(requesterResult.issues.some((issue) => issue.includes('requester')));

  const approval = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: mintTaskId(),
    experimentId: 'exp-approval-scope-1',
    sourceSha256: 'a'.repeat(64),
    targetProfiles: ['acp'],
    confirmation: true,
    confirmationText: 'Owner explicitly approved this candidate.',
    confirmedAt: new Date().toISOString(),
  };
  assert.equal(validateApproval(approval).ok, true);
  assert.equal(validateApproval({ ...approval, targetProfiles: [] }).ok, false,
    'an empty approved scope can never mean "all profiles" or default ACP');
  assert.equal(validateApproval({ ...approval, targetProfiles: ['acp', 'acp'] }).ok, false);
  assert.equal(validateApproval({ ...approval, targetProfiles: ['desktop'] }).ok, false);
});

test('B: projectTaskState bounds hostile strings, arrays, gates and nested functional checks', () => {
  const base = createTaskState({ taskId: mintTaskId() });
  const long = 'x'.repeat(3 * 1024 * 1024);
  const gates = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`gate_${index}_${'g'.repeat(80)}`, true]));
  const functionalCheck = {
    baseline: [{ label: long, tool: 'read', present: true, matched: false, resultSha256: 'a'.repeat(64), resultCharacters: 10 }],
    trial: [null, long, { tool: 'read', matched: true }],
    canary: [Array.from({ length: 1000 }, (_, index) => index % 2 === 0
      ? { label: long, tool: 'read', matched: true, resultCharacters: 10, secret: long }
      : [[[[[[{ label: long, tool: 'read', matched: true }]]]]]])],
  };
  const projected = projectTaskState({
    ...base,
    phase: 'awaiting-owner-confirmation',
    createdAt: long,
    updatedAt: long,
    experimentId: long,
    candidateSourceSha256: long,
    requestedTargetProfiles: Array.from({ length: 1000 }, () => long).concat(['web', 'invalid']),
    approval: {
      experimentId: long,
      sourceSha256: long,
      targetProfiles: Array.from({ length: 1000 }, () => long),
      confirmedAt: long,
    },
    publication: {
      id: long,
      pluginName: long,
      status: 'published',
      sourceSha256: long,
      approvedProfiles: Array.from({ length: 1000 }, () => long),
      reason: long,
    },
    decision: {
      kind: long,
      eligible: true,
      reasons: Array.from({ length: 1000 }, () => long),
    },
    gates,
    result: { summary: long, stable: true, observations: 2 },
    error: { code: long, message: long },
    revert: { ok: true, status: long },
    unknownField: long,
    functionalCheck,
  });
  assert.ok(projected);
  assert.equal(projected.unknownField, undefined);
  assert.ok(projected.createdAt.length <= 64);
  assert.ok(projected.taskId.length <= 128);
  assert.ok(projected.requestedTargetProfiles.length <= 8);
  assert.ok(projected.requestedTargetProfiles.every((profile) => profile.length <= 64));
  assert.ok(projected.approval.targetProfiles.length <= 8);
  assert.ok(projected.publication.approvedProfiles.length <= 8);
  assert.ok(Object.keys(projected.gates).length <= 32);
  assert.ok(projected.decision.reasons.length <= 8);
  assert.ok(projected.decision.reasons.every((reason) => reason.length <= 240));
  assert.ok(projected.decision.kind.length <= 64);
  assert.equal(projected.result.summary.length, 500);
  assert.ok(projected.error.code.length <= 80);
  assert.ok(projected.error.message.length <= 500);
  assert.ok(projected.revert.status.length <= 80);
  assert.ok(projected.functionalCheck.baseline.length <= 8);
  assert.ok(projected.functionalCheck.canary.length <= 16);
  const json = JSON.stringify(projected);
  assert.ok(json.length < 32 * 1024, `projection must stay bounded, got ${json.length}`);
  assert.equal(json.includes('"secret"'), false);
  // The legal small projection shape is unchanged.
  const normal = projectTaskState({
    ...base,
    phase: 'awaiting-owner-confirmation',
    requestedTargetProfiles: ['web', 'invalid'],
    publication: { status: 'desktop-only', approvedProfiles: ['acp'] },
    gates: { benefit: true, eligible: true, extra: 'drop' },
  });
  assert.deepEqual(normal.requestedTargetProfiles, ['web', 'invalid']);
  assert.equal(normal.gates.eligible, true);
  assert.equal(normal.gates.extra, undefined);
  assert.deepEqual(normal.publication.approvedProfiles, []);
});

test('C: workload steps and target tools that write, shell or drive the kernel are rejected', () => {
  const withWorkload = (name, candidateName = undefined) => {
    const request = validRequest();
    request.plan.verification.workload = {
      kind: 'workflow', id: 'wf-policy', repetitions: 1,
      steps: [{
        name,
        ...(candidateName === undefined ? {} : { candidateName }),
        role: 'target',
        arguments: { text: 'abc' },
        expected: { characters: 3, lines: 1 },
      }],
    };
    return validateTaskRequest(request);
  };
  assert.equal(withWorkload('text_stats', 'text_stats').ok, true,
    'a normal custom candidate tool is not caught by the write/shell policy');
  // The official `read_image` tool is read-only and therefore stays allowed
  // like `read`/`glob`/`grep`; the host still requires its definition to prove
  // concurrency safety before executing it.
  const readImage = validRequest();
  readImage.plan.verification.targetTool = 'read_image';
  for (const sample of readImage.plan.verification.samples) sample.tool = 'read_image';
  readImage.plan.verification.workload = {
    kind: 'workflow', id: 'wf-read-image', repetitions: 1,
    steps: [{ name: 'read_image', candidateName: 'read_image', role: 'target', arguments: {}, expected: null }],
  };
  assert.equal(validateTaskRequest(readImage).ok, true);
  for (const forbidden of ['bash', 'shell', 'exec', 'write', 'edit', 'apply_patch', 'run_code',
    'str_replace_editor', 'str_replace_custom', 'pwsh', 'powershell',
    'cordis_inspect', 'cordis_inspect_list', 'cordis_inspect_query', 'cordis_define', 'cordis_run',
    'terminal', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
    'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'wait_agent', 'spawn_teammate',
    'document_render', 'document_convert', 'document_recalculate',
    'office_render', 'office_convert', 'office_recalculate',
    'create_worktree', 'enter_worktree', 'exit_worktree',
    'user_terminal_list', 'user_terminal_read',
    'load_workspace_dependencies', 'lsp', 'run_code_diagnose', 'run_code_preflight',
    'evolution_measure', 'subagent', 'web_search', 'session_trace', 'plugin_manager']) {
    const result = withWorkload(forbidden, forbidden);
    assert.equal(result.ok, false, `${forbidden} must be rejected`);
    assert.ok(result.issues.some((issue) => /workload|must not|invalid/.test(issue)),
      `${forbidden}: ${result.issues.join('; ')}`);
  }
  for (const forbidden of ['bash', 'write', 'str_replace_editor', 'pwsh', 'powershell', 'cordis_inspect', 'cordis_inspect_list', 'terminal_open', 'team_task_list', 'document_render', 'office_render', 'create_worktree', 'user_terminal_read', 'evolution_trial', 'run_code', 'subagent', 'session_trace']) {
    const request = validRequest();
    request.plan.verification.targetTool = forbidden;
    request.plan.verification.samples[0].tool = forbidden;
    assert.equal(validateTaskRequest(request).ok, false, `${forbidden} target must be rejected`);
  }
});

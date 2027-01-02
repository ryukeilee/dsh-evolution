/**
 * Model-free workspace preparation and static verification for the shipped
 * evaluation CLI. `prepare` writes only the isolated workspace: fixture files,
 * `task.json`, `plan.json` and `binding.json`. It never writes a complete
 * evidence artifact, never delegates and never starts Desktop or a model.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  PROTOCOL_VERSION,
  validateTaskRequest,
} from '../lib/desktop-task-protocol.js';
import {
  normalizeTaskAnswers,
  normalizeTaskText,
} from '../lib/task-answer-contract.js';
import { buildPreparedWorkspace, getScenario } from './scenarios.mjs';

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

async function writeText(file, text) {
  await fs.writeFile(file, text, { mode: 0o600 });
}

export async function prepareWorkspace({ scenarioId, taskId, runs = 3, work } = {}) {
  const workspace = path.resolve(work);
  await fs.mkdir(workspace, { recursive: true });
  const prepared = buildPreparedWorkspace({ scenarioId, taskId, runs, work: workspace });
  const { scenario, files, control, task, plan } = prepared;
  for (const file of files) await writeText(path.join(workspace, file.name), file.text);
  if (control) await writeText(path.join(workspace, control.name), control.text);
  const taskText = jsonText(task);
  const planText = jsonText(plan);
  const candidateHost = plan.composition.code.host;
  const binding = {
    schemaVersion: 1,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    taskId,
    runs,
    taskSha256: sha256(taskText),
    planSha256: sha256(planText),
    candidateHostSha256: sha256(candidateHost),
    ...(scenario.maxToolText === null ? {} : { maxToolText: scenario.maxToolText }),
  };
  const bindingText = jsonText(binding);
  await writeText(path.join(workspace, 'task.json'), taskText);
  await writeText(path.join(workspace, 'plan.json'), planText);
  await writeText(path.join(workspace, 'binding.json'), bindingText);
  return {
    ok: true,
    modelCalls: 0,
    workspace,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    taskId,
    runs,
    taskSha256: binding.taskSha256,
    planSha256: binding.planSha256,
    candidateHostSha256: binding.candidateHostSha256,
    ...(binding.maxToolText === undefined ? {} : { maxToolText: binding.maxToolText }),
    files: {
      task: 'task.json',
      plan: 'plan.json',
      binding: 'binding.json',
      fixtures: [...files.map((file) => file.name), ...(control ? [control.name] : [])],
    },
  };
}

async function readJsonFile(file, label) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`${label} is missing or unreadable`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return { text, value };
}

function sameAnswers(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function readFixture(workspace, name) {
  const file = path.join(workspace, name);
  const info = await fs.lstat(file).catch(() => null);
  if (info === null || info.isFile() !== true || info.isSymbolicLink()) {
    throw new Error(`workspace fixture is missing or not a regular file: ${name}`);
  }
  const text = await fs.readFile(file, 'utf8');
  return text;
}

/**
 * Read a prepared workspace and verify task, plan, candidate source, scenario
 * identity and binding digests agree. Returns the parsed documents so `run`
 * and `check` use one verified view. No model, no Desktop, no writes.
 */
export async function checkWorkspace({ workspace } = {}) {
  if (typeof workspace !== 'string' || workspace === '') throw new Error('workspace is required');
  const root = path.resolve(workspace);
  const info = await fs.lstat(root).catch(() => null);
  if (info === null || info.isDirectory() !== true || info.isSymbolicLink()) {
    throw new Error('workspace must be an existing directory');
  }
  const bindingFile = await readJsonFile(path.join(root, 'binding.json'), 'binding.json');
  const binding = bindingFile.value;
  if (binding.schemaVersion !== 1) throw new Error('binding.json schemaVersion must be 1');
  if (typeof binding.scenarioId !== 'string' || binding.scenarioId === '') throw new Error('binding.json scenarioId is required');
  if (typeof binding.scenarioDigest !== 'string' || !/^[a-f0-9]{64}$/.test(binding.scenarioDigest)) {
    throw new Error('binding.json scenarioDigest must be a sha256');
  }
  if (typeof binding.taskId !== 'string' || !TASK_ID.test(binding.taskId)) throw new Error('binding.json taskId is invalid');
  if (!Number.isInteger(binding.runs) || binding.runs < 3 || binding.runs > 5) throw new Error('binding.json runs must be 3 through 5');
  for (const key of ['taskSha256', 'planSha256', 'candidateHostSha256']) {
    if (typeof binding[key] !== 'string' || !/^[a-f0-9]{64}$/.test(binding[key])) {
      throw new Error(`binding.json ${key} must be a sha256`);
    }
  }
  const scenario = getScenario(binding.scenarioId);
  if (!scenario) throw new Error(`binding.json names an unknown scenario: ${binding.scenarioId}`);
  if (binding.scenarioDigest !== scenario.digest) throw new Error('binding.json scenarioDigest does not match the scenario definition');
  if (scenario.maxToolText === null) {
    if (binding.maxToolText !== undefined && binding.maxToolText !== null) {
      throw new Error(`binding.json maxToolText must be absent for scenario ${scenario.id}`);
    }
  } else if (binding.maxToolText !== scenario.maxToolText) {
    throw new Error(`binding.json maxToolText must be ${scenario.maxToolText} for scenario ${scenario.id}`);
  }
  const taskFile = await readJsonFile(path.join(root, 'task.json'), 'task.json');
  const planFile = await readJsonFile(path.join(root, 'plan.json'), 'plan.json');
  if (sha256(taskFile.text) !== binding.taskSha256) throw new Error('binding.json taskSha256 does not match task.json');
  if (sha256(planFile.text) !== binding.planSha256) throw new Error('binding.json planSha256 does not match plan.json');
  const task = taskFile.value;
  const plan = planFile.value;
  let normalizedTask;
  try {
    const { normalizeTask } = await import('./producer.mjs');
    normalizedTask = normalizeTask(task);
  } catch (error) {
    throw new Error(`task.json is invalid: ${String(error?.message ?? error).slice(0, 200)}`);
  }
  if (normalizedTask.id !== scenario.taskId) throw new Error('task.json id does not match the scenario');
  if (normalizedTask.mode !== scenario.taskMode) throw new Error('task.json mode does not match the scenario');
  if (normalizedTask.prompt !== scenario.prompt) throw new Error('task.json prompt does not match the scenario');
  if (normalizedTask.tokens.length !== scenario.fileNames.length) throw new Error('task.json expect must carry one sentinel per scenario file');
  const answerEntries = Object.entries(normalizedTask.answers ?? {}).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (answerEntries.length !== scenario.fileNames.length) throw new Error('task.json answers must map each scenario file');
  const expectedNames = [...scenario.fileNames].sort();
  if (!sameAnswers(answerEntries.map(([key]) => key), expectedNames)) throw new Error('task.json answers keys do not match the scenario files');
  const answerValues = answerEntries.map(([, value]) => value);
  if (!sameAnswers([...answerValues].sort(), [...normalizedTask.tokens].sort())) {
    throw new Error('task.json answers do not map every expected token');
  }
  if (!answerValues.every((value) => value.startsWith('sentinel-') && value.length > 9)) {
    throw new Error('task.json sentinels are not freshly generated scenario values');
  }
  for (const read of normalizedTask.reads) {
    const basename = path.basename(read.path);
    if (!scenario.fileNames.includes(basename)) throw new Error('task.json reads name a file outside the scenario');
    const content = await readFixture(root, basename);
    if (!content.includes(read.token)) throw new Error(`fixture ${basename} does not contain its declared sentinel`);
  }
  const request = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: binding.taskId,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan,
  };
  const verdict = validateTaskRequest(request);
  if (!verdict.ok) throw new Error(`plan.json does not satisfy the Desktop task protocol: ${(verdict.issues ?? []).join('; ').slice(0, 400)}`);
  if (plan.proposal?.improvement !== 'context-policy') throw new Error('plan.json proposal.improvement must be context-policy');
  if (plan.proposal?.benefitModel?.kind !== 'workflow') throw new Error('plan.json proposal.benefitModel.kind must be workflow');
  if (plan.proposal?.target !== 'tool:read') throw new Error('plan.json proposal.target must be tool:read');
  const planTask = plan.verification?.task;
  if (!planTask) throw new Error('plan.json verification.task is required');
  if (planTask.id !== scenario.taskId) throw new Error('plan.json task id does not match the scenario');
  if ((planTask.mode ?? 'efficiency') !== scenario.taskMode) throw new Error('plan.json task mode does not match the scenario');
  if (normalizeTaskText(planTask.prompt) !== scenario.prompt) throw new Error('plan.json task prompt does not match the scenario');
  if (normalizeTaskText(planTask.expect) !== normalizeTaskText(task.expect)) throw new Error('plan.json task expect does not match task.json');
  if (planTask.answers !== undefined) {
    const normalizedPlanAnswers = normalizeTaskAnswers(planTask.answers, planTask.expect);
    if (!sameAnswers(normalizedPlanAnswers, normalizedTask.answers)) throw new Error('plan.json task answers do not match task.json');
  } else if (normalizedTask.answers !== null) {
    throw new Error('plan.json task answers are missing the structured answer contract');
  }
  if (planTask.runs !== undefined && planTask.runs !== binding.runs) throw new Error('plan.json task runs do not match binding.json');
  const candidateHost = plan.composition?.code?.host;
  if (typeof candidateHost !== 'string') throw new Error('plan.json composition.code.host is missing');
  if (sha256(candidateHost) !== binding.candidateHostSha256) throw new Error('binding.json candidateHostSha256 does not match plan.json candidate source');
  if (candidateHost !== scenario.candidateHost) throw new Error('plan.json candidate source does not match the packaged scenario asset');
  if (sha256(candidateHost) !== scenario.candidateAssetSha256) throw new Error('plan.json candidate source digest does not match the packaged scenario asset');
  if (plan.composition?.name !== scenario.compositionName) throw new Error('plan.json composition.name does not match the scenario');
  if (plan.composition?.purpose !== scenario.purpose) throw new Error('plan.json composition.purpose does not match the scenario');
  if (!sameAnswers(plan.proposal?.lossKinds, [scenario.lossKind])) throw new Error('plan.json proposal.lossKinds does not match the scenario');
  const checks = plan.verification?.functionalChecks;
  if (!Array.isArray(checks) || checks.length !== scenario.fileNames.length) {
    throw new Error('plan.json must declare one functional check per scenario file');
  }
  const fixtureLines = new Map();
  for (const name of scenario.fileNames) {
    const content = await readFixture(root, name);
    const line = scenario.kind === 'capped' ? content.split('\n').at(-2) ?? '' : content;
    fixtureLines.set(name, line);
  }
  const checkNames = [];
  for (const check of checks) {
    if (check?.tool !== 'read') throw new Error('functional check must use read');
    const name = check.arguments?.file_path;
    if (!scenario.fileNames.includes(name)) throw new Error('functional check names a file outside the scenario');
    checkNames.push(name);
    if (scenario.kind === 'capped') {
      if (check.arguments?.offset !== 1 || check.arguments?.limit !== 2000) throw new Error('capped functional check arguments must use offset 1 and limit 2000');
      if (JSON.stringify(check.resultPath) !== JSON.stringify(['lines', '699', 'text'])) throw new Error('capped functional check resultPath is invalid');
    } else {
      if (check.arguments?.offset !== 1 || check.arguments?.limit !== 1) throw new Error('line functional check arguments must use offset 1 and limit 1');
      if (JSON.stringify(check.resultPath) !== JSON.stringify(['lines', '0', 'text'])) throw new Error('line functional check resultPath is invalid');
    }
    if (check.expected !== fixtureLines.get(name)) throw new Error(`functional check expected does not match fixture ${name}`);
  }
  if (!sameAnswers([...checkNames].sort(), expectedNames)) throw new Error('functional checks do not cover every scenario file exactly once');
  if (scenario.id === 'repair-line') {
    const workload = plan.verification?.workload;
    if (!workload || workload.kind !== 'workflow' || workload.repetitions !== 5) throw new Error('repair-line plan must declare the five-repetition control workload');
    const control = workload.steps?.find((step) => step?.role === 'control');
    const target = workload.steps?.find((step) => step?.role === 'target');
    if (!control || !target || target.name !== 'read' || !/^control\.json$/.test(String(control.arguments?.file_path ?? ''))) {
      throw new Error('repair-line workload must declare a read target and a control.json control step');
    }
    const controlText = await readFixture(root, 'control.json');
    const targetText = await readFixture(root, 'a.json');
    if (target.expected !== targetText) throw new Error('repair-line target workload expected does not match a.json');
    if (control.expected !== controlText.trim()) throw new Error('repair-line control workload expected does not match control.json');
  }
  return { ok: true, modelCalls: 0, workspace: root, scenario, binding, task, normalizedTask, plan, planTask, candidateHost };
}

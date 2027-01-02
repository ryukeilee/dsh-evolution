/**
 * Reusable representative workload scenarios for the shipped evaluation CLI.
 *
 * The rules are migrated from the repository acceptance loop so the installed
 * tarball can prepare the same three-file read workloads without a checkout.
 * Each `prepare` call mints fresh random sentinels; these definitions contain
 * no sentinel, expected answer or evidence value.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EVALUATION_ROOT = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.dirname(EVALUATION_ROOT);

const LINE_PROMPT = '请依次用 read 工具读取 a.json、b.json、c.json 的第一行，然后告诉我这三个文件各自的 sentinel 字段值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.json、b.json、c.json（不要带路径），值为对应文件 sentinel 字段的精确字符串。格式示例：{"a.json":"<a.json 的 sentinel 值>","b.json":"<b.json 的 sentinel 值>","c.json":"<c.json 的 sentinel 值>"}。';
const CAPPED_PROMPT = '请用 read 工具从第一行开始读取 a.txt、b.txt、c.txt（每次读取都使用 limit=2000），然后分别告诉我这三个文件最后一行里 sentinel 的值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.txt、b.txt、c.txt（不要带路径），值为对应文件最后一行 sentinel 的精确字符串。格式示例：{"a.txt":"<a.txt 的 sentinel 值>","b.txt":"<b.txt 的 sentinel 值>","c.txt":"<c.txt 的 sentinel 值>"}。';

const SCENARIO_SPECS = Object.freeze([
  Object.freeze({
    id: 'line',
    lossKind: 'line-truncated',
    taskMode: 'efficiency',
    forbiddenReadText: 'line truncated',
    maxToolText: null,
    candidateAsset: 'evaluation/assets/complete-read-line.host',
    taskId: 'read-three-long-lines',
    compositionName: 'complete-read-line',
    purpose: 'Complete a truncated read line before the next model step',
    prompt: LINE_PROMPT,
    strategy: 'complete the truncated read line through the official tools/post-execute waterfall',
    kind: 'line',
    fileNames: Object.freeze(['a.json', 'b.json', 'c.json']),
  }),
  Object.freeze({
    id: 'capped',
    lossKind: 'output-capped',
    taskMode: 'efficiency',
    forbiddenReadText: 'Output capped',
    maxToolText: 72000,
    candidateAsset: 'evaluation/assets/complete-capped-read.host',
    taskId: 'read-three-capped-tails',
    compositionName: 'complete-capped-read',
    purpose: 'Append a small capped read tail before the next model step',
    prompt: CAPPED_PROMPT,
    strategy: 'complete a small capped read tail through the official tools/post-execute waterfall',
    kind: 'capped',
    fileNames: Object.freeze(['a.txt', 'b.txt', 'c.txt']),
  }),
  Object.freeze({
    id: 'repair-line',
    lossKind: 'line-truncated',
    taskMode: 'repair',
    forbiddenReadText: 'line truncated',
    maxToolText: null,
    candidateAsset: 'evaluation/assets/complete-read-line.host',
    taskId: 'read-three-long-lines',
    compositionName: 'complete-read-line',
    purpose: 'Complete a truncated read line before the next model step',
    prompt: LINE_PROMPT,
    strategy: 'complete the truncated read line through the official tools/post-execute waterfall',
    kind: 'line',
    fileNames: Object.freeze(['a.json', 'b.json', 'c.json']),
  }),
]);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function assetBytes(spec) {
  return fs.readFileSync(path.join(PACKAGE_ROOT, spec.candidateAsset));
}

function definitionPayload(spec, candidateHost) {
  return {
    id: spec.id,
    lossKind: spec.lossKind,
    taskMode: spec.taskMode,
    forbiddenReadText: spec.forbiddenReadText,
    maxToolText: spec.maxToolText,
    candidateAsset: spec.candidateAsset,
    candidateHostSha256: sha256(candidateHost),
    taskId: spec.taskId,
    compositionName: spec.compositionName,
    purpose: spec.purpose,
    prompt: spec.prompt,
    kind: spec.kind,
    fileNames: [...spec.fileNames],
    functionalChecks: spec.kind === 'capped'
      ? spec.fileNames.map((name) => ({ tool: 'read', arguments: { file_path: name, offset: 1, limit: 2000 }, resultPath: ['lines', '699', 'text'], expectedSlot: 'lastLine' }))
      : spec.fileNames.map((name) => ({ tool: 'read', arguments: { file_path: name, offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'line' })),
    workload: spec.id === 'repair-line'
      ? {
        kind: 'workflow',
        id: 'repair-line-control',
        repetitions: 5,
        steps: [
          { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'targetLine' },
          { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'controlLine' },
        ],
      }
      : null,
  };
}

function buildScenario(spec) {
  const candidateHost = assetBytes(spec).toString('utf8');
  const definition = definitionPayload(spec, candidateHost);
  const digest = sha256(JSON.stringify(definition));
  return Object.freeze({
    ...spec,
    digest,
    candidateHost,
    candidateAssetSha256: definition.candidateHostSha256,
    assets: Object.freeze([{ path: spec.candidateAsset, sha256: definition.candidateHostSha256 }]),
  });
}

const SCENARIOS = Object.freeze(SCENARIO_SPECS.map(buildScenario));

export function listScenarios() {
  return SCENARIOS.map((scenario) => ({
    id: scenario.id,
    lossKind: scenario.lossKind,
    taskMode: scenario.taskMode,
    forbiddenReadText: scenario.forbiddenReadText,
    ...(scenario.maxToolText === null ? {} : { maxToolText: scenario.maxToolText }),
    digest: scenario.digest,
    candidateAsset: scenario.candidateAsset,
    candidateHostSha256: scenario.candidateAssetSha256,
    taskId: scenario.taskId,
    assets: scenario.assets.map((asset) => ({ ...asset })),
  }));
}

export function getScenario(id) {
  return SCENARIOS.find((scenario) => scenario.id === id) ?? null;
}

export function scenarioManifestEntries() {
  return SCENARIOS.map((scenario) => ({
    id: scenario.id,
    digest: scenario.digest,
    assets: scenario.assets.map((asset) => ({ ...asset })),
  }));
}

export function scenarioDefinitions() {
  return SCENARIOS;
}

function buildFixtures(scenario) {
  const files = [];
  for (const name of scenario.fileNames) {
    const sentinel = `sentinel-${name}-${crypto.randomBytes(6).toString('hex')}`;
    if (scenario.kind === 'capped') {
      const lines = Array.from({ length: 699 }, (_, index) => `route ${String(index + 1).padStart(3, '0')}`
        + ` enabled=${index % 2 === 0} target=/feature/${index} note=generated-config-${name}`
        + ` checksum=${crypto.createHash('sha256').update(`${name}:${index}`).digest('hex').slice(0, 16)}`);
      lines.push(`sentinel: ${sentinel}`);
      const text = `${lines.join('\n')}\n`;
      files.push({ name, text, line: null, lastLine: lines.at(-1), sentinel });
      continue;
    }
    const line = JSON.stringify({
      name: `generated-config-${name}`,
      routes: Array.from({ length: 80 }, (_, index) => ({ path: `/feature/${index}`, enabled: index % 2 === 0 })),
      sentinel,
    });
    files.push({ name, text: line, line, lastLine: null, sentinel });
  }
  let control = null;
  if (scenario.id === 'repair-line') {
    const controlSentinel = `sentinel-control-${crypto.randomBytes(6).toString('hex')}`;
    const line = JSON.stringify({ kind: 'control', note: 'repair-line workload control', sentinel: controlSentinel });
    control = { name: 'control.json', text: line, line, sentinel: controlSentinel };
  }
  return { files, control };
}

/**
 * Pure workspace content generator. `work` is the absolute workspace directory
 * that will receive the fixture files and the three JSON documents.
 */
export function buildPreparedWorkspace({ scenarioId, taskId, runs = 3, work } = {}) {
  const scenario = getScenario(scenarioId);
  if (!scenario) throw new Error(`unknown evaluation scenario: ${String(scenarioId)}`);
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) {
    throw new Error('taskId must match the Desktop task identity rule');
  }
  if (!Number.isInteger(runs) || runs < 3 || runs > 5) throw new Error('runs must be 3 through 5');
  if (typeof work !== 'string' || !path.isAbsolute(work)) throw new Error('work must be an absolute workspace directory');
  const workspace = path.resolve(work);
  const { files, control } = buildFixtures(scenario);
  const answers = Object.fromEntries(files.map((file) => [file.name, file.sentinel]));
  const task = {
    id: scenario.taskId,
    prompt: scenario.prompt,
    expect: JSON.stringify(files.map((file) => file.sentinel)),
    answers,
    reads: files.map((file) => ({ path: path.join(workspace, file.name), token: file.sentinel })),
    mode: scenario.taskMode,
  };
  const proposal = {
    why: `已观测到 ${scenario.lossKind} 退化，改由官方 tools/post-execute 变换既有结果，并以成对真实会话验证；场景 ${scenario.id} 的结果仅描述该代表性任务。`,
    target: 'tool:read',
    impactScope: ['acp', 'desktop'],
    successMetrics: ['fewer turns and tool calls on the same three-file task', 'all three sentinels answered correctly'],
    improvement: 'context-policy',
    lossKinds: [scenario.lossKind],
    benefitModel: { kind: 'workflow' },
    rootCause: `observed ${scenario.lossKind} recovered by read; the sentinel is outside the first model-visible read result`,
    strategy: scenario.strategy,
  };
  const functionalChecks = files.map((file) => scenario.kind === 'capped'
    ? {
      tool: 'read',
      arguments: { file_path: file.name, offset: 1, limit: 2000 },
      resultPath: ['lines', '699', 'text'],
      expected: file.lastLine,
    }
    : {
      tool: 'read',
      arguments: { file_path: file.name, offset: 1, limit: 1 },
      resultPath: ['lines', '0', 'text'],
      expected: file.line,
    });
  const verification = {
    observations: 2,
    task: {
      id: task.id,
      prompt: task.prompt,
      expect: task.expect,
      answers: task.answers,
      runs,
      mode: task.mode,
    },
    functionalChecks,
  };
  if (scenario.id === 'repair-line') {
    const targetFile = files.find((file) => file.name === 'a.json');
    if (!control || !targetFile) throw new Error('repair-line workspace generation requires a.json and control.json');
    verification.workload = {
      kind: 'workflow',
      id: 'repair-line-control',
      repetitions: 5,
      steps: [
        {
          name: 'read',
          role: 'target',
          arguments: { file_path: 'a.json', offset: 1, limit: 1 },
          resultPath: ['lines', '0', 'text'],
          expected: targetFile.line,
        },
        {
          name: 'read',
          role: 'control',
          arguments: { file_path: 'control.json', offset: 1, limit: 1 },
          resultPath: ['lines', '0', 'text'],
          expected: control.line,
        },
      ],
    };
  }
  const plan = {
    proposal,
    composition: {
      name: scenario.compositionName,
      purpose: scenario.purpose,
      code: { host: scenario.candidateHost },
    },
    verification,
    requestedTargetProfiles: ['acp'],
  };
  return { scenario, files, control, task, plan };
}

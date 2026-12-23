/**
 * Shared protocol for the ACP → Desktop evolution task channel.
 *
 * Both sides of the channel are separate processes that share one DSH_HOME:
 * the `desktop-task-host` entry runs inside the official Desktop runtime and
 * owns every task state file, while `desktop-task-client` runs inside the ACP
 * profile and only writes requests and bound owner approvals. This module has
 * no process or profile assumptions: it validates the on-disk documents,
 * decides legal phase transitions, and performs the atomic file operations the
 * channel needs. It never imports official packages and never talks to a
 * network service.
 *
 * Trust boundary: the directory is 0700 and every file 0600, but any process
 * of the same OS user can write it. It is a transport, not an authorization
 * boundary — promotion authority stays inside the Desktop Evolution kernel
 * (eight gates + explicit owner confirmation).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeTaskAnswers, normalizeTaskText, parseExpectTokens } from './task-answer-contract.js';
import { normalizeCanaryVerification } from './canary-verification.js';
import { isForbiddenTaskTool } from './task-tool-policy.js';

export const PROTOCOL_VERSION = 1;
export const SCHEMA_VERSION = 1;
export const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const EXPERIMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
export const PROFILE_NAMES = Object.freeze(['acp', 'web']);
export const PHASES = Object.freeze([
  'accepted',
  'running',
  'awaiting-owner-confirmation',
  'promoting',
  'canary-observing',
  'stable',
  'failed',
  'interrupted',
  'cancelled',
]);
export const TERMINAL_PHASES = Object.freeze(['stable', 'failed', 'interrupted', 'cancelled']);
export const MAX_HOST_CODE_BYTES = 48 * 1024;
export const MAX_TASK_TEXT = 4000;
export const MAX_SAMPLES = 5;
export const MAX_OBSERVATIONS = 5;
export const IMPROVEMENT_FORMS = Object.freeze(['tool', 'context-policy']);
// The dimension a paired real-session artifact proves. `efficiency` (the
// default) is a cheaper route to the same correct answer; `repair` is a wrong
// answer that becomes correct, and is only measurable when the plan says so.
export const TASK_MODES = Object.freeze(['efficiency', 'repair']);
// A context-policy candidate has no tool of its own, so the only deterministic
// proof that it is active is the transformed output of an existing read-only
// tool. The task channel must not become a way to drive arbitrary host tools
// from ACP, so this check is limited to the official read-only tools whose
// effects are visible in their own output.
export const FUNCTIONAL_CHECK_TOOLS = Object.freeze(['read', 'glob', 'grep']);
export const MAX_FUNCTIONAL_CHECKS = 8;
// Explicit verification scope for a success fact: bounded degradation kinds
// only, never free text. The pattern matches the shared-experience
// degradationKind rule.
export const LOSS_KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_LOSS_KINDS = 8;

// Optional task-coupled verification. A context-policy candidate registers no
// tool and has no capability self-test; its only admissible evidence is a
// paired real-session run of this exact task, recorded by the acceptance
// harness and bound to the candidate Host source. The plan declares *what* task
// was run; it never carries the measurements.
export const TASK_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 120 },
    prompt: { type: 'string', minLength: 1, maxLength: 2000 },
    expect: { type: 'string', minLength: 1, maxLength: 500 },
    runs: { type: 'integer', minimum: 3, maximum: 5 },
    mode: { type: 'string', enum: [...TASK_MODES] },
    answers: {
      type: 'object',
      description: 'Optional structured answer contract: file name to exact expected value. The final assistant message must reproduce this mapping as one JSON object.',
      additionalProperties: { type: 'string', minLength: 1, maxLength: 200 },
    },
  }, required: ['id', 'prompt', 'expect'],
};

// Optional paired workload. Legacy samples remain capability self-tests.
export const WORKLOAD_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['workflow'] },
    id: { type: 'string', minLength: 1, maxLength: 120 },
    repetitions: { type: 'integer', minimum: 1, maximum: 5 },
    steps: { type: 'array', minItems: 1, maxItems: 8, items: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Installed baseline tool.' },
        candidateName: { type: 'string', description: 'Candidate path tool; defaults to name for a control.' },
        role: { type: 'string', enum: ['target', 'control'] },
        arguments: { type: 'object', description: 'Identical arguments in both paths; bounded to 2048 JSON characters.' },
        resultPath: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 100 } },
        expected: { description: 'Shared exact expected JSON at resultPath, bounded to 16384 JSON characters.' },
      }, required: ['name', 'role', 'arguments', 'expected'],
    } },
  }, required: ['kind', 'id', 'repetitions', 'steps'],
};

const ALLOWED_TRANSITIONS = Object.freeze({
  accepted: Object.freeze(['running', 'failed', 'interrupted', 'cancelled']),
  running: Object.freeze(['awaiting-owner-confirmation', 'promoting', 'stable', 'failed', 'interrupted', 'cancelled']),
  'awaiting-owner-confirmation': Object.freeze(['promoting', 'stable', 'failed', 'interrupted', 'cancelled']),
  promoting: Object.freeze(['canary-observing', 'stable', 'failed', 'interrupted']),
  'canary-observing': Object.freeze(['stable', 'failed', 'interrupted']),
  stable: Object.freeze([]),
  failed: Object.freeze([]),
  interrupted: Object.freeze([]),
  cancelled: Object.freeze([]),
});

/** Every path the channel touches, derived from one DSH_HOME. */
export function taskChannelPaths(dshHome) {
  const root = path.join(path.resolve(dshHome), 'storages', 'evolution', 'desktop-tasks');
  return {
    root,
    ready: path.join(root, 'host.json'),
    inbox: path.join(root, 'inbox'),
    state: path.join(root, 'state'),
    approvals: path.join(root, 'approvals'),
    claims: path.join(root, 'claims'),
    // Paired real-session artifacts written by the acceptance harness before a
    // context-policy task is delegated; the host reads them by taskId only, so a
    // plan cannot point the host at an arbitrary path.
    taskEvidence: path.join(root, 'task-evidence'),
  };
}

export function isTerminalPhase(phase) {
  return TERMINAL_PHASES.includes(phase);
}

export function canTransition(from, to) {
  return Array.isArray(ALLOWED_TRANSITIONS[from]) && ALLOWED_TRANSITIONS[from].includes(to);
}

/** SHA-256 of the candidate Host composition exactly as the task supplied it. */
export function candidateSourceDigest(hostCode) {
  if (typeof hostCode !== 'string') throw new Error('candidate source must be a string');
  return crypto.createHash('sha256').update(hostCode).digest('hex');
}

/** A deterministic, collision-resistant task identity minted by the client. */
export function mintTaskId(now = Date.now(), random = crypto.randomBytes(4).toString('hex')) {
  return `desktop-task-${now.toString(36)}-${random}`;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLosslessJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (!value || typeof value !== 'object') return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value) || !isLosslessJson(value[index], ancestors)) return false;
      }
      return true;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) return false;
    for (const key of Object.keys(value)) {
      if (!isLosslessJson(value[key], ancestors)) return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function boundedString(value, field, max) {
  if (typeof value !== 'string') return `${field} must be a string`;
  if (value.length === 0) return `${field} must not be empty`;
  if (value.length > max) return `${field} must be at most ${max} characters`;
  return null;
}

function boundedTaskText(value, field, max) {
  const rawIssue = boundedString(value, field, max);
  if (rawIssue !== null) return rawIssue;
  return boundedString(normalizeTaskText(value), field, max);
}

function boundedStringArray(value, field, maxItems, maxLength) {
  if (!Array.isArray(value) || value.length === 0) return `${field} must be a non-empty array`;
  if (value.length > maxItems) return `${field} must contain at most ${maxItems} items`;
  for (let index = 0; index < value.length; index += 1) {
    const issue = boundedString(value[index], `${field}[${index}]`, maxLength);
    if (issue !== null) return issue;
  }
  return null;
}

function issue(result, message) {
  if (message !== null) result.issues.push(message);
  return message === null;
}

/**
 * Validate one task request. Unknown fields are rejected so a newer client
 * cannot silently lose semantics on an older host.
 */
export function validateTaskRequest(value) {
  const issues = [];
  const ok = () => issues.length === 0;
  if (!isRecord(value)) return { ok: false, issues: ['request must be an object'] };
  const allowed = ['schemaVersion', 'protocol', 'taskId', 'createdAt', 'requester', 'plan', 'cwd'];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) issues.push(`unexpected field: ${key}`);
  if (value.schemaVersion !== SCHEMA_VERSION) issues.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (value.protocol !== PROTOCOL_VERSION) issues.push(`protocol must be ${PROTOCOL_VERSION}`);
  if (typeof value.taskId !== 'string' || !TASK_ID_PATTERN.test(value.taskId)) issues.push('taskId is invalid');
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) issues.push('createdAt must be an ISO timestamp');
  if (value.cwd !== undefined && (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd))) issues.push('cwd must be an absolute path when present');
  if (!isRecord(value.requester)) issues.push('requester must be an object');
  else {
    for (const key of Object.keys(value.requester)) {
      if (!['profile', 'sessionId'].includes(key)) issues.push(`unexpected requester field: ${key}`);
    }
    if (value.requester.profile !== 'acp') issues.push('requester.profile must be acp');
    if (value.requester.sessionId !== undefined) {
      issue({ issues }, boundedString(value.requester.sessionId, 'requester.sessionId', 200));
    }
  }
  const plan = value.plan;
  if (!isRecord(plan)) issues.push('plan must be an object');
  else {
    const planAllowed = ['proposal', 'composition', 'verification', 'requestedTargetProfiles'];
    for (const key of Object.keys(plan)) if (!planAllowed.includes(key)) issues.push(`unexpected plan field: ${key}`);
    const proposal = plan.proposal;
    let improvement = 'tool';
    if (!isRecord(proposal)) issues.push('plan.proposal must be an object');
    else {
      for (const key of Object.keys(proposal)) if (!['why', 'target', 'impactScope', 'successMetrics', 'strategy', 'rootCause', 'benefitModel', 'improvement', 'lossKinds'].includes(key)) issues.push(`unexpected proposal field: ${key}`);
      issue({ issues }, boundedString(proposal.why, 'plan.proposal.why', 4000));
      issue({ issues }, boundedString(proposal.target, 'plan.proposal.target', 500));
      issue({ issues }, boundedStringArray(proposal.impactScope, 'plan.proposal.impactScope', 16, 200));
      issue({ issues }, boundedStringArray(proposal.successMetrics, 'plan.proposal.successMetrics', 16, 500));
      // Optional strategy/rootCause travel to the Desktop kernel unchanged; the
      // ACP side never synthesizes them. Bounds mirror evolution_propose.
      if (proposal.strategy !== undefined) issue({ issues }, boundedString(proposal.strategy, 'plan.proposal.strategy', 4096));
      if (proposal.rootCause !== undefined) issue({ issues }, boundedString(proposal.rootCause, 'plan.proposal.rootCause', 2000));
      if (proposal.benefitModel !== undefined) {
        if (!isRecord(proposal.benefitModel)) issues.push('plan.proposal.benefitModel must be an object');
        else {
          for (const key of Object.keys(proposal.benefitModel)) {
            if (!['kind', 'metric'].includes(key)) issues.push(`unexpected plan.proposal.benefitModel field: ${key}`);
          }
          if (!['workflow', 'capability'].includes(proposal.benefitModel.kind)) issues.push('plan.proposal.benefitModel.kind must be workflow or capability');
          if (proposal.benefitModel.metric !== undefined) {
            issue({ issues }, boundedString(proposal.benefitModel.metric, 'plan.proposal.benefitModel.metric', 80));
          }
        }
      }
      if (proposal.improvement !== undefined) {
        if (!IMPROVEMENT_FORMS.includes(proposal.improvement)) issues.push(`plan.proposal.improvement must be ${IMPROVEMENT_FORMS.join(' or ')}`);
        else improvement = proposal.improvement;
      }
      if (improvement === 'context-policy' && proposal.benefitModel?.kind !== 'workflow') {
        issues.push('a context-policy improvement must declare benefitModel.kind = "workflow"');
      }
      if (proposal.lossKinds !== undefined) {
        if (!Array.isArray(proposal.lossKinds) || proposal.lossKinds.length === 0 || proposal.lossKinds.length > MAX_LOSS_KINDS) {
          issues.push(`plan.proposal.lossKinds must contain 1 through ${MAX_LOSS_KINDS} bounded degradation kinds`);
        } else {
          proposal.lossKinds.forEach((kind, index) => {
            if (typeof kind !== 'string' || !LOSS_KIND_PATTERN.test(kind)) {
              issues.push(`plan.proposal.lossKinds[${index}] is not a bounded degradation kind`);
            }
          });
        }
      }
    }
    const composition = plan.composition;
    if (!isRecord(composition)) issues.push('plan.composition must be an object');
    else {
      for (const key of Object.keys(composition)) if (!['name', 'purpose', 'code'].includes(key)) issues.push(`unexpected composition field: ${key}`);
      issue({ issues }, boundedString(composition.name, 'plan.composition.name', 120));
      issue({ issues }, boundedString(composition.purpose, 'plan.composition.purpose', 500));
      const code = composition.code;
      if (!isRecord(code)) issues.push('plan.composition.code must be an object');
      else {
        for (const key of Object.keys(code)) if (!['host', 'client'].includes(key)) issues.push(`unexpected composition.code field: ${key}`);
        const hostIssue = boundedString(code.host, 'plan.composition.code.host', MAX_HOST_CODE_BYTES);
        issue({ issues }, hostIssue);
        if (code.client !== undefined) {
          // The task channel is Host-only: a client half would be silently
          // dropped by the host, so reject the request instead of losing it.
          issues.push('plan.composition.code.client is not supported; the task channel is Host-only');
        }
      }
    }
    const verification = plan.verification;
    if (!isRecord(verification)) issues.push('plan.verification must be an object');
    else {
      for (const key of Object.keys(verification)) if (!['targetTool', 'observations', 'samples', 'workload', 'task', 'functionalCheck', 'functionalChecks'].includes(key)) issues.push(`unexpected verification field: ${key}`);
      // The declared mode decides which contract the paired runs are read under,
      // so it has to be known before the workload rules: a repair is the only
      // context-policy form that may carry a workload. A malformed value is
      // reported once, in the task block below.
      const declaredTask = isRecord(verification.task) ? verification.task : null;
      const repairTask = declaredTask?.mode === 'repair';
      if (verification.workload !== undefined) {
        const workload = verification.workload;
        if (!isRecord(workload) || workload.kind !== 'workflow') issues.push('verification.workload must be a workflow scenario');
        if (isRecord(workload)) {
          for (const key of Object.keys(workload)) if (!Object.hasOwn(WORKLOAD_SCHEMA.properties, key)) issues.push(`unexpected workload field: ${key}`);
          issue({ issues }, boundedString(workload.id, 'workload.id', 120));
          if (!Number.isInteger(workload.repetitions) || workload.repetitions < 1 || workload.repetitions > 5) issues.push('workload.repetitions must be 1 through 5');
          if (!Array.isArray(workload.steps) || workload.steps.length < 1 || workload.steps.length > 8) issues.push('workload.steps must contain 1 through 8 steps');
          else for (const step of workload.steps) {
            if (!isRecord(step)) { issues.push('workload step must be an object'); continue; }
            for (const key of Object.keys(step)) if (!Object.hasOwn(WORKLOAD_SCHEMA.properties.steps.items.properties, key)) issues.push(`unexpected workload step field: ${key}`);
            if (typeof step.name !== 'string' || !TOOL_NAME_PATTERN.test(step.name)
              || (step.candidateName !== undefined && (typeof step.candidateName !== 'string' || !TOOL_NAME_PATTERN.test(step.candidateName)))) {
              issues.push('workload tool name is invalid');
            } else if (isForbiddenTaskTool(step.name) || (step.candidateName !== undefined && isForbiddenTaskTool(step.candidateName))) {
              issues.push(/^evolution_/.test(step.name) || /^evolution_/.test(step.candidateName ?? '')
                ? 'workload steps must not use the evolution_ namespace of the kernel or drive write, shell, delegation or background tools'
                : 'workload steps must not drive kernel, write, shell, delegation or background tools');
            }
            if (!['target', 'control'].includes(step.role)) issues.push('workload role must be target or control');
            if (!isRecord(step.arguments) || !isLosslessJson(step.arguments) || JSON.stringify(step.arguments).length > 2048) issues.push('workload arguments must be bounded lossless JSON');
            if (!Object.hasOwn(step, 'expected') || !isLosslessJson(step.expected) || JSON.stringify(step.expected).length > 16384) issues.push('workload expected must be bounded lossless JSON');
            if (step.resultPath !== undefined && (!Array.isArray(step.resultPath) || step.resultPath.length > 8 || step.resultPath.some((key) => typeof key !== 'string' || key.length > 100))) issues.push('workload resultPath is invalid');
            if (step.role === 'control' && step.candidateName !== undefined && step.candidateName !== step.name) issues.push('workload controls must use the same installed tool');
            if (step.role === 'target' && repairTask && improvement === 'context-policy') {
              // A context policy registers no candidate tool: it transforms what
              // enters an existing one, so the target step must run the installed
              // tool unchanged and the Trial supplies the difference.
              if (step.candidateName !== undefined) issues.push('a repair context-policy workload target must not declare candidateName');
            } else if (step.role === 'target' && step.candidateName !== verification.targetTool) issues.push('workload target candidateName must match verification.targetTool');
          }
        }
      }
      if (improvement === 'context-policy') {
        // A context policy has no tool of its own: it transforms the messages
        // that enter a step. Declaring a target tool or a capability sample
        // would describe a different (tool-form) experiment.
        if (verification.targetTool !== undefined) issues.push('a context-policy plan must not declare verification.targetTool');
        if (verification.samples !== undefined) issues.push('a context-policy plan must not declare capability samples');
        if (verification.workload !== undefined && !repairTask) issues.push('a context-policy plan is verified by task evidence, not a paired tool workload');
      } else if (typeof verification.targetTool !== 'string' || !TOOL_NAME_PATTERN.test(verification.targetTool)) issues.push('plan.verification.targetTool is invalid');
      const checkFunctionalDescriptor = (check, at) => {
        if (!isRecord(check)) { issues.push(`${at} must be an object`); return; }
        for (const key of Object.keys(check)) if (!['tool', 'arguments', 'resultPath', 'expected'].includes(key)) issues.push(`${at} has unexpected field: ${key}`);
        if (typeof check.tool !== 'string' || !TOOL_NAME_PATTERN.test(check.tool)) issues.push(`${at}.tool is invalid`);
        else if (!FUNCTIONAL_CHECK_TOOLS.includes(check.tool)) issues.push(`${at}.tool must be one of ${FUNCTIONAL_CHECK_TOOLS.join(', ')}`);
        if (!isRecord(check.arguments) || !isLosslessJson(check.arguments) || JSON.stringify(check.arguments).length > 4096) issues.push(`${at}.arguments must be bounded lossless JSON`);
        if (!Object.hasOwn(check, 'expected') || !isLosslessJson(check.expected) || JSON.stringify(check.expected).length > 16384) issues.push(`${at}.expected must be bounded lossless JSON`);
        if (check.resultPath !== undefined && (!Array.isArray(check.resultPath) || check.resultPath.length > 8 || check.resultPath.some((key) => typeof key !== 'string' || key.length > 100))) issues.push(`${at}.resultPath is invalid`);
      };
      if (verification.functionalCheck !== undefined && verification.functionalChecks !== undefined) {
        issues.push('plan.verification must declare either functionalCheck or functionalChecks, not both');
      }
      if (verification.functionalCheck !== undefined) {
        checkFunctionalDescriptor(verification.functionalCheck, 'plan.verification.functionalCheck');
      }
      if (verification.functionalChecks !== undefined) {
        const checks = verification.functionalChecks;
        if (!Array.isArray(checks) || checks.length === 0 || checks.length > MAX_FUNCTIONAL_CHECKS) {
          issues.push(`plan.verification.functionalChecks must contain 1 through ${MAX_FUNCTIONAL_CHECKS} checks`);
        } else {
          checks.forEach((check, index) => checkFunctionalDescriptor(check, `plan.verification.functionalChecks[${index}]`));
        }
      }
      if (improvement === 'context-policy' && verification.functionalCheck === undefined && verification.functionalChecks === undefined) {
        issues.push('a context-policy plan must declare verification.functionalCheck');
      }
      if (improvement !== 'context-policy' && (verification.functionalCheck !== undefined || verification.functionalChecks !== undefined)) {
        issues.push('plan.verification.functionalCheck is only valid for a context-policy improvement');
      }
      // The candidate may only be verified through its own tool. Samples that
      // name another tool would turn the task channel into a way to drive
      // existing host tools (including the Evolution kernel) from ACP, so they
      // are rejected before anything reaches the Desktop runtime.
      if (typeof verification.targetTool === 'string' && isForbiddenTaskTool(verification.targetTool)) {
        issues.push(/^evolution_/.test(verification.targetTool)
          ? 'plan.verification.targetTool must not use the evolution_ namespace of the kernel'
          : 'plan.verification.targetTool must not drive kernel, write, shell, delegation or background tools');
      }
      if (!Number.isInteger(verification.observations) || verification.observations < 1 || verification.observations > MAX_OBSERVATIONS) {
        issues.push(`plan.verification.observations must be an integer from 1 through ${MAX_OBSERVATIONS}`);
      }
      if (improvement !== 'context-policy' && (!Array.isArray(verification.samples) || verification.samples.length === 0 || verification.samples.length > MAX_SAMPLES)) {
        issues.push(`plan.verification.samples must contain 1 through ${MAX_SAMPLES} samples`);
      } else if (improvement !== 'context-policy') {
        verification.samples.forEach((sample, index) => {
          const at = `plan.verification.samples[${index}]`;
          if (!isRecord(sample)) { issues.push(`${at} must be an object`); return; }
          for (const key of Object.keys(sample)) if (!['label', 'tool', 'arguments', 'expected'].includes(key)) issues.push(`${at} has unexpected field: ${key}`);
          issue({ issues }, boundedString(sample.label, `${at}.label`, 200));
          if (typeof sample.tool !== 'string' || !TOOL_NAME_PATTERN.test(sample.tool)) issues.push(`${at}.tool is invalid`);
          else if (isForbiddenTaskTool(sample.tool)) issues.push(/^evolution_/.test(sample.tool)
            ? `${at}.tool must not use the evolution_ namespace of the kernel`
            : `${at}.tool must not drive kernel, write, shell, delegation or background tools`);
          else if (sample.tool !== verification.targetTool) issues.push(`${at}.tool must equal plan.verification.targetTool; samples may only call the candidate tool`);
          if (!isLosslessJson(sample.arguments ?? {})) issues.push(`${at}.arguments must be lossless JSON`);
          if (!Object.hasOwn(sample, 'expected')) issues.push(`${at}.expected is required`);
          else if (!isLosslessJson(sample.expected)) issues.push(`${at}.expected must be lossless JSON`);
        });
      }
      if (verification.task !== undefined) {
        const task = verification.task;
        if (!isRecord(task)) issues.push('plan.verification.task must be an object');
        else {
          for (const key of Object.keys(task)) if (!Object.hasOwn(TASK_SCHEMA.properties, key)) issues.push(`unexpected task field: ${key}`);
          issue({ issues }, boundedString(task.id, 'plan.verification.task.id', 120));
          if (typeof task.id === 'string' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(task.id)) {
            issues.push('plan.verification.task.id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$ (no spaces)');
          }
          issue({ issues }, boundedTaskText(task.prompt, 'plan.verification.task.prompt', 2000));
          const expectIssue = boundedTaskText(task.expect, 'plan.verification.task.expect', 500);
          issue({ issues }, expectIssue);
          if (expectIssue === null && parseExpectTokens(task.expect).length === 0) {
            issues.push('plan.verification.task.expect must contain at least one expected value');
          }
          if (Object.hasOwn(task, 'answers')) {
            try { normalizeTaskAnswers(task.answers, typeof task.expect === 'string' ? task.expect : ''); }
            catch (error) { issues.push(`plan.verification.task.answers is invalid: ${String(error?.message ?? error).slice(0, 200)}`); }
          }
          if (task.runs !== undefined && (!Number.isInteger(task.runs) || task.runs < 3 || task.runs > 5)) issues.push('plan.verification.task.runs must be an integer from 3 through 5');
          if (task.mode !== undefined) {
            if (!TASK_MODES.includes(task.mode)) issues.push(`plan.verification.task.mode must be ${TASK_MODES.join(' or ')}`);
            else if (task.mode === 'repair') {
              // A repair trades on correctness, so the deterministic workload is
              // what keeps it visible: a wrong-to-right move needs the full
              // repetition budget to be a measurement instead of one lucky run.
              if (!isRecord(verification.workload)) issues.push('a repair plan must declare plan.verification.workload');
              else if (verification.workload.repetitions !== 5) issues.push('a repair plan must declare five workload repetitions');
            }
          }
        }
      } else if (improvement === 'context-policy') {
        issues.push('a context-policy plan must declare plan.verification.task');
      }
    }
    if (plan.requestedTargetProfiles !== undefined) {
      const targets = plan.requestedTargetProfiles;
      if (!Array.isArray(targets) || targets.length === 0 || targets.length > PROFILE_NAMES.length
        || targets.some((target) => !PROFILE_NAMES.includes(target))
        || new Set(targets).size !== targets.length) {
        issues.push(`plan.requestedTargetProfiles must be unique values from ${PROFILE_NAMES.join(', ')}`);
      }
    }
    // The host binds the plan to a durable canary obligation through the same
    // normalizer that validates its shape, depth and text bounds at promotion.
    // Validate that descriptor here too, before a request is written and long
    // before a Trial is mounted or owner approval is awaited.
    if (issues.length === 0) {
      const descriptorFor = (check) => ({
        tool: check.tool,
        arguments: check.arguments ?? {},
        ...(check.resultPath === undefined ? {} : { resultPath: check.resultPath }),
        expected: check.expected,
      });
      const samplesFor = () => verification.samples.map((sample) => ({
        label: sample.label,
        arguments: sample.arguments ?? {},
        expected: sample.expected,
      }));
      let request = null;
      if (improvement !== 'context-policy' && isRecord(verification.workload)) {
        request = {
          workload: {
            targetTool: verification.targetTool,
            samples: samplesFor(),
            id: verification.workload.id,
            repetitions: verification.workload.repetitions,
            steps: verification.workload.steps,
          },
          observations: verification.observations,
        };
      } else if (improvement !== 'context-policy') {
        request = { tool: verification.targetTool, samples: samplesFor(), observations: verification.observations };
      } else if (Array.isArray(verification.functionalChecks)) {
        request = { checks: verification.functionalChecks.map(descriptorFor), observations: verification.observations };
      } else if (isRecord(verification.functionalCheck)) {
        request = { ...descriptorFor(verification.functionalCheck), observations: verification.observations };
      }
      if (request !== null && normalizeCanaryVerification(request) === null) {
        issues.push('plan.verification must bind as a bounded lossless canary verification descriptor');
      }
    }
  }
  return ok() ? { ok: true, value } : { ok: false, issues };
}

export function validateTaskState(value) {
  if (!isRecord(value)) return { ok: false, issues: ['state must be an object'] };
  const issues = [];
  if (value.schemaVersion !== SCHEMA_VERSION) issues.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (value.protocol !== PROTOCOL_VERSION) issues.push(`protocol must be ${PROTOCOL_VERSION}`);
  if (typeof value.taskId !== 'string' || !TASK_ID_PATTERN.test(value.taskId)) issues.push('taskId is invalid');
  if (!PHASES.includes(value.phase)) issues.push(`phase must be one of ${PHASES.join(', ')}`);
  if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt))) issues.push('updatedAt must be an ISO timestamp');
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
}

/** Validate one bound owner approval. The identity fields are mandatory. */
export function validateApproval(value) {
  if (!isRecord(value)) return { ok: false, issues: ['approval must be an object'] };
  const issues = [];
  const allowed = ['schemaVersion', 'protocol', 'taskId', 'experimentId', 'sourceSha256', 'confirmation', 'confirmationText', 'targetProfiles', 'confirmedAt'];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) issues.push(`unexpected field: ${key}`);
  if (value.schemaVersion !== SCHEMA_VERSION) issues.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (value.protocol !== PROTOCOL_VERSION) issues.push(`protocol must be ${PROTOCOL_VERSION}`);
  if (typeof value.taskId !== 'string' || !TASK_ID_PATTERN.test(value.taskId)) issues.push('taskId is invalid');
  if (typeof value.experimentId !== 'string' || !EXPERIMENT_ID_PATTERN.test(value.experimentId)) issues.push('experimentId is invalid');
  if (typeof value.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceSha256)) issues.push('sourceSha256 must be 64 lowercase hex characters');
  if (value.confirmation !== true) issues.push('confirmation must be true');
  issue({ issues }, boundedString(value.confirmationText, 'confirmationText', 2000));
  if (!Array.isArray(value.targetProfiles) || value.targetProfiles.length === 0 || value.targetProfiles.length > PROFILE_NAMES.length
    || value.targetProfiles.some((target) => !PROFILE_NAMES.includes(target))
    || new Set(value.targetProfiles).size !== value.targetProfiles.length) {
    issues.push(`targetProfiles must contain unique values from ${PROFILE_NAMES.join(', ')}`);
  }
  if (typeof value.confirmedAt !== 'string' || Number.isNaN(Date.parse(value.confirmedAt))) issues.push('confirmedAt must be an ISO timestamp');
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
}

/** The initial state a host writes before it starts executing a task. */
export function createTaskState({ taskId, now = new Date().toISOString(), host = null }) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) throw new Error('createTaskState requires a valid taskId');
  return {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'accepted',
    createdAt: now,
    updatedAt: now,
    host,
    attempt: 1,
    experimentId: null,
    candidateSourceSha256: null,
    kernelSourceSha256: null,
    approval: null,
    gates: null,
    decision: null,
    publication: null,
    result: null,
    error: null,
    revert: null,
  };
}

/** Return a new state with the transition applied, or throw on an illegal edge. */
export function transitionTaskState(state, phase, patch = {}, now = new Date().toISOString()) {
  if (!isRecord(state) || !PHASES.includes(state.phase)) throw new Error('transitionTaskState requires a valid state');
  if (!PHASES.includes(phase)) throw new Error(`unknown phase: ${phase}`);
  if (!canTransition(state.phase, phase)) throw new Error(`illegal task phase transition: ${state.phase} -> ${phase}`);
  return { ...state, ...patch, phase, updatedAt: now };
}

/** Bound, serializable view the ACP client returns to the model. */
export function projectTaskState(state) {
  if (!isRecord(state)) return null;
  const result = isRecord(state.result) ? state.result : null;
  const error = isRecord(state.error) ? state.error : null;
  const approval = isRecord(state.approval) ? state.approval : null;
  const publication = isRecord(state.publication) ? state.publication : null;
  const gates = isRecord(state.gates) ? state.gates : null;
  const decision = isRecord(state.decision) ? state.decision : null;
  const revert = isRecord(state.revert) ? state.revert : null;
  const textOrNull = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : null);
  const profileList = (value) => {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const profile of value) {
      if (typeof profile !== 'string') continue;
      out.push(profile.slice(0, 64));
      if (out.length >= 8) break;
    }
    return out;
  };
  const boundedGateEntries = (value) => {
    const entries = [];
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (key.length > 64 || typeof value[key] !== 'boolean') continue;
      entries.push([key, value[key]]);
      if (entries.length >= 32) break;
    }
    return entries;
  };
  const boundedReasons = (value) => {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const row of value) {
      if (typeof row !== 'string') continue;
      out.push(row.slice(0, 240));
      if (out.length >= 8) break;
    }
    return out;
  };
  const projectFunctionalCheck = (check, depth = 0) => {
    if (depth > 4) return null;
    if (Array.isArray(check)) {
      return check.slice(0, MAX_FUNCTIONAL_CHECKS)
        .map((entry) => projectFunctionalCheck(entry, depth + 1))
        .filter(Boolean);
    }
    if (!isRecord(check)) return null;
    return {
      label: typeof check.label === 'string' ? check.label.slice(0, 80) : null,
      tool: typeof check.tool === 'string' ? check.tool.slice(0, 120) : null,
      present: check.present === true,
      matched: check.matched === true,
      resultSha256: typeof check.resultSha256 === 'string' && /^[a-f0-9]{64}$/.test(check.resultSha256) ? check.resultSha256 : null,
      resultCharacters: Number.isInteger(check.resultCharacters) && check.resultCharacters >= 0
        && check.resultCharacters <= Number.MAX_SAFE_INTEGER ? check.resultCharacters : null,
    };
  };
  const metrics = (raw) => Object.fromEntries(['successRate', 'failureRate', 'errorCount', 'durationMs']
    .filter((key) => Number.isFinite(raw?.[key])).map((key) => [key, raw[key]]));
  return {
    taskId: textOrNull(state.taskId, 128),
    phase: textOrNull(state.phase, 40),
    terminal: isTerminalPhase(state.phase),
    createdAt: textOrNull(state.createdAt, 64),
    updatedAt: textOrNull(state.updatedAt, 64),
    experimentId: textOrNull(state.experimentId, 128),
    candidateSourceSha256: textOrNull(state.candidateSourceSha256, 128),
    // The model must be able to read back the exact profiles it has to pass to
    // `confirm`; the Desktop host fails closed on any difference.
    requestedTargetProfiles: Array.isArray(state.requestedTargetProfiles)
      ? profileList(state.requestedTargetProfiles) : null,
    kernelSourceSha256: textOrNull(state.kernelSourceSha256, 128),
    gates: gates === null ? null : Object.fromEntries(boundedGateEntries(gates)),
    decision: decision === null ? null : {
      kind: textOrNull(decision.kind, 64),
      eligible: typeof decision.eligible === 'boolean' ? decision.eligible : null,
      reasons: boundedReasons(decision.reasons),
    },
    workload: isRecord(state.workload) ? {
      scenarioId: textOrNull(state.workload.scenarioId, 120),
      scenarioDigest: textOrNull(state.workload.scenarioDigest, 80),
      evidenceKind: 'experimental-workflow',
      benefit: state.workload.comparison?.benefit === true,
      sufficient: state.workload.comparison?.workload?.sufficient === true,
      before: metrics(state.workload.comparison?.beforeMetrics),
      after: metrics(state.workload.comparison?.afterMetrics),
    } : null,
    functionalCheck: isRecord(state.functionalCheck) ? {
      baseline: projectFunctionalCheck(state.functionalCheck.baseline),
      trial: projectFunctionalCheck(state.functionalCheck.trial),
      canary: Array.isArray(state.functionalCheck.canary)
        ? state.functionalCheck.canary.slice(0, 16).map((entry) => projectFunctionalCheck(entry)).filter(Boolean) : [],
    } : null,
    approval: approval === null ? null : {
      experimentId: textOrNull(approval.experimentId, 128),
      sourceSha256: textOrNull(approval.sourceSha256, 128),
      targetProfiles: profileList(approval.targetProfiles),
      confirmedAt: textOrNull(approval.confirmedAt, 64),
    },
    publication: publication === null ? null : {
      id: textOrNull(publication.id, 128),
      pluginName: textOrNull(publication.pluginName, 128),
      status: textOrNull(publication.status, 40),
      sourceSha256: textOrNull(publication.sourceSha256, 128),
      approvedProfiles: publication.status === 'published' ? profileList(publication.approvedProfiles) : [],
      reason: textOrNull(publication.reason, 64),
    },
    result: result === null ? null : {
      summary: textOrNull(result.summary, 500),
      stable: result.stable === true,
      observations: Number.isInteger(result.observations) ? result.observations : null,
    },
    verificationPending: isRecord(state.verificationPending) ? {
      status: state.verificationPending.status === 'unavailable' ? 'unavailable' : null,
      kind: textOrNull(state.verificationPending.kind, 32),
      reason: textOrNull(state.verificationPending.reason, 32),
      code: textOrNull(state.verificationPending.code, 64),
      category: textOrNull(state.verificationPending.category, 64),
      digest: textOrNull(state.verificationPending.digest, 80),
      at: textOrNull(state.verificationPending.at, 64),
    } : null,
    revert: revert === null ? null : {
      ok: revert.ok === true,
      status: textOrNull(revert.status, 80),
    },
    error: error === null ? null : {
      code: textOrNull(error.code, 80),
      message: textOrNull(error.message, 500),
    },
  };
}

/** Resolve the ready document of a live host; null when absent or malformed. */
export async function readReady(dshHome) {
  const value = await readJson(taskChannelPaths(dshHome).ready);
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== SCHEMA_VERSION || value.protocol !== PROTOCOL_VERSION) return null;
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.instanceId !== 'string' || value.instanceId.length === 0) return null;
  return value;
}

/** Same-machine liveness proof used by the client. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Parse one host-owned task claim identity; null when the record is incomplete. */
export function parseTaskClaim(value) {
  if (!isRecord(value)) return null;
  if (!Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.instanceId !== 'string' || value.instanceId.length === 0) return null;
  return value;
}

/** Read one task claim record; null when missing, unreadable, or malformed. */
export async function readTaskClaim(dshHome, taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) return null;
  try {
    return parseTaskClaim(await readJson(path.join(taskChannelPaths(dshHome).claims, `${taskId}.lock`)));
  } catch {
    return null;
  }
}

export async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function readJsonSync(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Atomic, durable JSON write: sibling temp file, fsync, rename, fsync directory. */
export async function writeJson(file, value, { mode = 0o600 } = {}) {
  const directory = path.dirname(file);
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const bytes = `${JSON.stringify(value, null, 2)}\n`;
  const descriptor = await fsp.open(temporary, 'wx', mode);
  try {
    await descriptor.writeFile(bytes, 'utf8');
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
  await fsp.rename(temporary, file);
  if (process.platform !== 'win32') {
    const handle = await fsp.open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

/** List the JSON documents of one channel directory, sorted by name. */
export async function listJsonFiles(directory) {
  try {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => path.join(directory, entry.name)).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

/** Remove a file if it exists; never follows a symlink outside the channel. */
export async function removeFile(file) {
  try {
    await fsp.unlink(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

/** True when the file is a regular file (not a symlink or directory). */
export async function isRegularFile(file) {
  try {
    return (await fsp.lstat(file)).isFile();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

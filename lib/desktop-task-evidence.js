/**
 * Shared binding rules for paired real-session task evidence.
 *
 * The Desktop task host (which consumes evidence) and the shipped evaluation
 * CLI `validate` command (which checks evidence before a task is delegated)
 * must agree on every field that binds an artifact to a plan, a candidate and
 * a task identity. This module is the single implementation of those rules and
 * of the complete/incomplete classification. It performs no I/O of its own
 * beyond the explicit artifact reader below, never launches a model or process,
 * and never decides whether an artifact is a promotion benefit (the kernel's
 * `validateTaskBenefit()` remains that authority).
 */
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { normalizeTaskText, taskAnswersDigest } from './task-answer-contract.js';

export const DESKTOP_TASK_EVIDENCE_CODES = Object.freeze({
  MISSING: 'E_DESKTOP_TASK_EVIDENCE_MISSING',
  INVALID: 'E_DESKTOP_TASK_EVIDENCE_INVALID',
  INCOMPLETE: 'E_DESKTOP_TASK_EVIDENCE_INCOMPLETE',
  MISMATCH: 'E_DESKTOP_TASK_EVIDENCE_MISMATCH',
});

export const TASK_EVIDENCE_INCOMPLETE_MESSAGE = 'the task evidence is incomplete; an unfinished paired run is unknown evidence and cannot be measured or promoted';

/** The evidence error shape the host's task state machine records. */
export function taskEvidenceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function taskEvidenceDigest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function taskEvidenceMismatch(label) {
  return taskEvidenceError(DESKTOP_TASK_EVIDENCE_CODES.MISMATCH,
    `the task evidence does not match the plan: ${label}`);
}

/**
 * The task mode is part of the evidence claim. A measured efficiency gain
 * cannot substantiate a declared repair, and an artifact without an explicit
 * mode describes the default (efficiency) contract.
 */
export function assertTaskEvidenceModeBinding(declared, taskBenefit) {
  const declaredMode = declared?.mode ?? 'efficiency';
  const artifactMode = taskBenefit?.task?.mode ?? 'efficiency';
  if (artifactMode !== declaredMode) throw taskEvidenceMismatch('mode');
}

/** Classify a parsed artifact as complete evidence or incomplete/unknown. */
export function classifyTaskEvidenceArtifact(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.complete !== true) {
    return { ok: false, code: DESKTOP_TASK_EVIDENCE_CODES.INCOMPLETE, message: TASK_EVIDENCE_INCOMPLETE_MESSAGE };
  }
  return { ok: true, artifact: value };
}

/**
 * Read and classify one task evidence file with the host's error codes. A
 * missing file is MISSING, malformed JSON is INVALID, an unfinished artifact is
 * INCOMPLETE; unknown or damaged state is never guessed into evidence.
 */
export async function readTaskEvidenceArtifact(file) {
  const exists = await fs.access(file).then(() => true, () => false);
  if (!exists) {
    return {
      ok: false,
      code: DESKTOP_TASK_EVIDENCE_CODES.MISSING,
      message: `no paired real-session evidence for task ${file}`,
    };
  }
  let value;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    const detail = String(error?.message ?? 'unknown').replace(/\s+/g, ' ').slice(0, 200);
    return {
      ok: false,
      code: DESKTOP_TASK_EVIDENCE_CODES.INVALID,
      message: `the task evidence could not be read: ${detail}`,
    };
  }
  return classifyTaskEvidenceArtifact(value);
}

/**
 * Field-by-field binding mismatches in the host's historical order. Empty
 * means the artifact is bound to this task, plan declaration and candidate
 * source. Evaluation callers can report every mismatch; the host throws the
 * first one with the same code and message.
 */
export function taskEvidenceBindingMismatches({
  artifact,
  taskId,
  declared,
  candidateHost,
  candidateHostSha256,
} = {}) {
  const mismatches = [];
  const add = (label) => mismatches.push({ label, error: taskEvidenceMismatch(label) });
  if (artifact?.taskId !== taskId) add('taskId');
  const expectedHostSha256 = typeof candidateHostSha256 === 'string'
    ? candidateHostSha256
    : (typeof candidateHost === 'string' ? taskEvidenceDigest(candidateHost) : null);
  if (expectedHostSha256 !== null && artifact?.candidateHostSha256 !== expectedHostSha256) add('candidate source');
  if (artifact?.task?.id !== declared?.id) add('task id');
  if (artifact?.task?.promptSha256 !== taskEvidenceDigest(normalizeTaskText(declared?.prompt))) add('prompt');
  if (artifact?.task?.expectSha256 !== taskEvidenceDigest(normalizeTaskText(declared?.expect))) add('expect');
  const declaredAnswersSha256 = declared?.answers === undefined ? null : taskAnswersDigest(declared.answers);
  const artifactAnswersSha256 = artifact?.task && Object.prototype.hasOwnProperty.call(artifact.task, 'answersSha256')
    ? artifact.task.answersSha256 : null;
  if (declaredAnswersSha256 === null) {
    if (artifactAnswersSha256 !== null) add('answer contract');
  } else if (artifactAnswersSha256 !== declaredAnswersSha256) {
    add('answer contract');
  }
  if (declared?.runs !== undefined
    && (artifact?.runs?.baseline !== declared.runs || artifact?.runs?.candidate !== declared.runs)) {
    add('declared run count');
  }
  const declaredMode = declared?.mode ?? 'efficiency';
  const artifactMode = artifact?.task?.mode ?? 'efficiency';
  if (artifactMode !== declaredMode) add('mode');
  return mismatches;
}

/** Throw the first binding mismatch exactly as the Desktop host does. */
export function assertTaskEvidenceBinding(options = {}) {
  const [first] = taskEvidenceBindingMismatches(options);
  if (first) throw first.error;
  return true;
}

// Re-exported for callers that validate a declaration's own hashes/digests in
// the same place (evaluation validate): one canonical hash helper.
export { normalizeTaskText, taskAnswersDigest };

/**
 * Model-free validation of a paired real-session artifact against a prepared
 * workspace and the kernel's own `validateTaskBenefit()`.
 *
 * Binding checks come from `lib/desktop-task-evidence.js`, the same module the
 * Desktop task host uses, so the CLI cannot accept an artifact the Desktop host
 * would reject (or vice versa). The kernel remains the authority for whether
 * the measured paired run is a benefit on the applicable host; a complete
 * artifact with no benefit is a refusal, never a success.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {
  readTaskEvidenceArtifact,
  taskEvidenceBindingMismatches,
} from '../lib/desktop-task-evidence.js';
import { validateTaskBenefit } from '../lib/orchestrator.js';
import { checkWorkspace } from './prepare.mjs';
import { readDesktopVersions } from './producer.mjs';

const DEFAULT_DESKTOP_BINARY = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

export async function validateTaskEvidenceArtifact({ workspace, artifactFile, binary } = {}) {
  if (typeof artifactFile !== 'string' || artifactFile === '') throw new Error('artifact path is required');
  const verified = await checkWorkspace({ workspace });
  const { binding, plan, planTask, candidateHost, scenario } = verified;
  const resolvedArtifact = path.resolve(artifactFile);
  const read = await readTaskEvidenceArtifact(resolvedArtifact);
  if (!read.ok) {
    const error = new Error(read.message);
    error.code = read.code;
    throw error;
  }
  const artifact = read.artifact;
  const mismatches = taskEvidenceBindingMismatches({
    artifact,
    taskId: binding.taskId,
    declared: planTask,
    candidateHost,
  });
  if (mismatches.length > 0) {
    const error = new Error(`the task evidence does not match the workspace plan: ${mismatches.map((row) => row.label).join(', ')}`);
    error.code = 'E_DESKTOP_TASK_EVIDENCE_MISMATCH';
    throw error;
  }
  const expectedCandidateSha = sha256(candidateHost);
  if (binding.candidateHostSha256 !== expectedCandidateSha) {
    throw new Error('binding.json candidateHostSha256 does not match the plan candidate source');
  }
  // Reading the Desktop package versions is a local read-only process under
  // ELECTRON_RUN_AS_NODE. It is not a model call and cannot be skipped: an
  // unprovable applicability fails closed instead of guessing the host.
  const applicability = readDesktopVersions(binary ?? DEFAULT_DESKTOP_BINARY);
  if (!applicability || applicability.dsh === 'unknown' || applicability.cordis === 'unknown') {
    throw new Error('host applicability is unknown; real-session evidence cannot be bound to this host');
  }
  const improvement = plan.proposal?.improvement ?? 'tool';
  const verdict = validateTaskBenefit(artifact, {
    hostSha256: expectedCandidateSha,
    taskId: binding.taskId,
    improvement,
    applicability,
  });
  if (!verdict.ok) {
    throw new Error(`the kernel refused the task evidence: ${(verdict.issues ?? ['unknown issue']).join('; ').slice(0, 500)}`);
  }
  if (verdict.benefit !== true) {
    throw new Error('the kernel measured no benefit in this artifact; a complete run without measured benefit is not acceptable evidence');
  }
  return {
    ok: true,
    modelCalls: 0,
    workspace: verified.workspace,
    artifact: resolvedArtifact,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    binding: {
      ok: true,
      taskId: binding.taskId,
      candidateHostSha256: expectedCandidateSha,
      task: {
        id: planTask.id,
        mode: planTask.mode ?? 'efficiency',
        promptSha256: artifact.task.promptSha256,
        expectSha256: artifact.task.expectSha256,
        ...(artifact.task.answersSha256 === undefined ? {} : { answersSha256: artifact.task.answersSha256 }),
      },
      runs: { baseline: artifact.runs.baseline, candidate: artifact.runs.candidate },
    },
    kernel: {
      ok: true,
      benefit: verdict.benefit === true,
      issues: [],
    },
    benefit: {
      ok: true,
      benefit: true,
      improvement,
      hostApplicability: applicability,
    },
  };
}

/**
 * Verification pipeline orchestrator.
 * Never calls Atlassian APIs directly — receives context from integrations/getContext.js.
 * OWNER: Tayyab
 */

import { runContractAgent } from './contractAgent.js';
import { runAuditorAgent } from './auditorAgent.js';
import { runSkepticAgent } from './skepticAgent.js';
import { detectDrift } from './driftAgent.js';
import { detectTampering } from './tamper.js';
import { computeConfidenceAndGate } from './confidence.js';
import { assertValidVerdict } from '../shared/schema.js';
import { fakeVerify, isFakeMode } from './fakeVerify.js';

/**
 * Runs the full Verdict verification pipeline on an aggregated context object.
 * @param {object} context
 * @param {object} params
 * @param {string} params.issueKey
 * @param {string} params.runId
 * @param {object} [params.settings]
 * @returns {Promise<object>} Validated verdict matching src/shared/schema.js
 */
export async function verify(context, { issueKey, runId, settings } = {}) {
  // VERDICT_FAKE=true: return an example verdict without running any agents.
  if (isFakeMode()) {
    return fakeVerify(context, { issueKey, runId });
  }

  const resolvedIssueKey = issueKey || context?.issue?.key || 'UNKNOWN-0';
  const resolvedRunId = runId || `run-${Date.now()}`;

  try {
    return await runPipeline(context, { issueKey: resolvedIssueKey, runId: resolvedRunId, settings });
  } catch (error) {
    // Never crash the queue: return a schema-valid error verdict the UI can show.
    console.error(`verify failed for ${resolvedIssueKey} (${resolvedRunId}):`, error);
    return errorVerdict(resolvedIssueKey, resolvedRunId, error?.message || 'Unknown error');
  }
}

/**
 * A schema-valid verdict for a failed run. The message goes in `error`, not in specDefects,
 * so the panel does not show a crash as a Spec-Defect.
 */
export function errorVerdict(issueKey, runId, message) {
  return {
    issueKey,
    runId,
    status: 'error',
    error: `Verification failed: ${message}`,
    overallConfidence: 0,
    gate: 'warn',
    claims: [],
    tamperFlags: [],
    driftFlags: [],
    specDefects: [],
  };
}

async function runPipeline(context, { issueKey, runId, settings }) {
  const resolvedIssueKey = issueKey;
  const resolvedRunId = runId;

  const [contractResult, tamperFlags, driftFlags] = await Promise.all([
    runContractAgent(context),
    Promise.resolve(detectTampering(context?.pullRequest)),
    Promise.resolve(detectDrift(context)),
  ]);

  const auditedClaims = await runAuditorAgent(contractResult.claims, context);

  const finalClaims = await runSkepticAgent({
    auditedClaims,
    tamperFlags,
    specDefects: contractResult.specDefects,
    context,
  });

  const { overallConfidence, gate } = computeConfidenceAndGate({
    claims: finalClaims,
    tamperFlags,
    driftFlags,
    specDefects: contractResult.specDefects,
    settings,
  });

  const verdict = {
    issueKey: resolvedIssueKey,
    runId: resolvedRunId,
    status: 'done',
    overallConfidence,
    gate,
    claims: finalClaims,
    tamperFlags,
    driftFlags,
    specDefects: contractResult.specDefects,
  };

  return assertValidVerdict(verdict);
}

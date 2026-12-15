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

  // TODO(Tayyab): Orchestrate parallel agent execution, retries, and rich evidence synthesis.
  const resolvedIssueKey = issueKey || context?.issue?.key || 'UNKNOWN-0';
  const resolvedRunId = runId || `run-${Date.now()}`;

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

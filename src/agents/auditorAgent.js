/**
 * Auditor Agent: decides, for each claim, whether the PR proves it.
 *
 * 1. Rules (always): auditorRules.js checks code changes, test changes and test results.
 * 2. AI (only when VERDICT_AI is on): one model call reviews all claims at once.
 *    Hard rule findings (Contradicted) always win; if the AI call fails, the rules answer stands.
 * OWNER: Tayyab
 */

import { CLAIM_VERDICTS, EVIDENCE_TYPES } from '../shared/constants.js';
import { auditWithRules } from './auditorRules.js';
import { callModel, isAiEnabled } from './model.js';

const MAX_DIFF_CHARS = 24000;

const AUDITOR_PROMPT = `You are the Auditor in a code review pipeline. For each claim, decide if the pull request proves it.
Verdicts:
- "Verified": the code implements it AND a test checks it, and tests pass
- "Unverified": not enough proof in the data
- "Contradicted": the data shows it is false, or the test for it was removed or weakened
- "Spec-Defect": the claim itself is ambiguous or conflicts with another claim
Only cite files, lines and commits that appear in DATA. Never invent links.
Return a JSON array with one item per claim:
[{ "id": "c1", "verdict": "Verified", "evidence": [{ "type": "pr|test|commit", "path": "file path or commit hash", "note": "one short sentence" }] }]`;

/** Keeps test files first, then cuts the total patch text to fit the model. */
export function trimFilesForModel(changedFiles = [], maxChars = MAX_DIFF_CHARS) {
  const isTest = (f) => /(^|\/)(test|tests|__tests__|spec)\/|(\.test\.|\.spec\.)/i.test(f?.path || '');
  const ordered = [...changedFiles.filter(isTest), ...changedFiles.filter((f) => !isTest(f))];
  let budget = maxChars;
  return ordered.map((f) => {
    const patch = String(f?.patch || '');
    const kept = patch.slice(0, Math.max(0, budget));
    budget -= kept.length;
    return { path: f?.path, patch: kept.length < patch.length ? `${kept}\n... [cut to fit]` : kept };
  });
}

async function auditWithModel(claims, context) {
  const pr = context?.pullRequest || {};
  const reply = await callModel(AUDITOR_PROMPT, {
    claims: claims.map((c) => ({ id: c.id, text: c.text })),
    files: trimFilesForModel(pr.changedFiles),
    commits: (pr.commits || []).map((c) => ({ hash: c.hash, message: c.message })),
    testResults: pr.testResults || null,
  });
  const list = Array.isArray(reply) ? reply : reply?.claims || reply?.verdicts || [];
  return new Map(list.filter((v) => v && typeof v.id === 'string').map((v) => [v.id, v]));
}

function cleanModelEvidence(items, prUrl) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((e) => e && typeof e.note === 'string' && e.note.trim())
    .slice(0, 4)
    .map((e) => ({
      type: EVIDENCE_TYPES.includes(e.type) ? e.type : 'pr',
      url: prUrl && e.path ? `${prUrl}#chg-${e.path}` : prUrl || '',
      note: `AI: ${e.note.trim()}`,
    }));
}

/**
 * Evaluates each claim against PR evidence.
 * @param {Array<{ id: string, text: string }>} claims
 * @param {object} context
 * @returns {Promise<Array<{ id, text, verdict, evidence, skepticNote }>>}
 */
export async function runAuditorAgent(claims, context) {
  const ruleResults = auditWithRules(claims, context);
  if (!isAiEnabled() || !context?.pullRequest) {
    return ruleResults;
  }

  let modelResults;
  try {
    modelResults = await auditWithModel(claims, context);
  } catch (error) {
    console.warn(`Auditor AI call failed, using rules only: ${error.message}`);
    return ruleResults;
  }

  const prUrl = context.pullRequest.url || '';
  return ruleResults.map((rule) => {
    const ai = modelResults.get(rule.id);
    if (!ai || !CLAIM_VERDICTS.includes(ai.verdict) || rule.verdict === 'Contradicted') {
      return rule; // hard rule evidence wins, and bad AI answers are ignored
    }
    return {
      ...rule,
      verdict: ai.verdict,
      evidence: [...cleanModelEvidence(ai.evidence, prUrl), ...rule.evidence],
    };
  });
}

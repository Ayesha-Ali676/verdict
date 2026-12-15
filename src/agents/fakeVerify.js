/**
 * Fake verify: returns a ready-made example verdict instead of running the agents.
 * Lets the UI, storage, ledger and Done gate be built and tested before the real AI is connected.
 *
 * Turn it on with the environment variable VERDICT_FAKE=true
 *   forge variables set VERDICT_FAKE true
 * Turn it off (use the real pipeline) by removing it or setting it to false.
 *
 * OWNER: Tayyab
 */

import { createRequire } from 'node:module';
import { assertValidVerdict } from '../shared/schema.js';

const require = createRequire(import.meta.url);

const FIXTURES = {
  pass: require('../shared/fixtures/verdict.pass.json'),
  contradicted: require('../shared/fixtures/verdict.contradicted.json'),
  specdefect: require('../shared/fixtures/verdict.specdefect.json'),
};

// Order used for issue keys that are not listed in KNOWN_KEYS.
const ROTATION = ['pass', 'contradicted', 'specdefect'];

// Each example answer was written for one issue key, so those keys always get it.
const KNOWN_KEYS = {
  [FIXTURES.pass.issueKey]: 'pass',
  [FIXTURES.contradicted.issueKey]: 'contradicted',
  [FIXTURES.specdefect.issueKey]: 'specdefect',
};

/**
 * True when the app should return fake verdicts instead of running the agents.
 * @returns {boolean}
 */
export function isFakeMode() {
  return String(process.env.VERDICT_FAKE || '').trim().toLowerCase() === 'true';
}

/**
 * Picks which example answer an issue key gets. The same key always gets the same answer.
 * @param {string} issueKey
 * @returns {'pass' | 'contradicted' | 'specdefect'}
 */
export function pickFixtureName(issueKey = '') {
  if (KNOWN_KEYS[issueKey]) return KNOWN_KEYS[issueKey];
  let sum = 0;
  for (const ch of String(issueKey)) sum += ch.charCodeAt(0);
  return ROTATION[sum % ROTATION.length];
}

/**
 * Returns a fake, schema-valid verdict for the issue, without calling any AI.
 * Same signature as verify(), so it can stand in for it.
 * @param {object} context
 * @param {object} params
 * @param {string} [params.issueKey]
 * @param {string} [params.runId]
 * @returns {Promise<object>}
 */
export async function fakeVerify(context, { issueKey, runId } = {}) {
  const resolvedIssueKey = issueKey || context?.issue?.key || 'UNKNOWN-0';
  const resolvedRunId = runId || `run-${Date.now()}`;
  const fixture = FIXTURES[pickFixtureName(resolvedIssueKey)];

  // Deep copy, so callers can never change the shared example data.
  const verdict = structuredClone(fixture);
  verdict.issueKey = resolvedIssueKey;
  verdict.runId = resolvedRunId;

  return assertValidVerdict(verdict);
}

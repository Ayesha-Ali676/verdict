/**
 * Auditor rules: checks each claim against the PR's code changes, test changes and test results
 * with plain code (no AI). Always available, free, and gives the same answer every time.
 * OWNER: Tayyab
 */

const TEST_FILE_PATTERN = /(^|\/)(test|tests|__tests__|spec)\/|(\.test\.|\.spec\.)/i;
const ASSERTION_PATTERN = /\b(expect|assert\w*|should)\b/i;
const WEAK_ASSERTION_PATTERN =
  /\.(toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual|toBeTruthy|toBeDefined|toBeFalsy)\(|\.skip\(|\bxit\(|\bxdescribe\(|@Ignore/;
const SUSPICIOUS_COMMIT_PATTERN =
  /(to|make|get)\s+(ci|tests?|build)\s+(to\s+)?pass|adjust\w*\s+.*test|(skip|disable|loosen|relax)\w*\s+.*test/i;
// Settings only: `const maxAttempts = 10` or `MAX_ATTEMPTS = 10` / `MAX_ATTEMPTS: 10`.
// Loop counters (`let attempt = 0`) and ordinary object fields (`retryAfter: 60`) are not settings.
const CONSTANT_PATTERNS = [
  /\bconst\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+(?:\.\d+)?)\b/g,
  /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z]{3,})\s*[:=]\s*(\d+(?:\.\d+)?)\b/g,
];
// The same amount written in another unit (15 minutes = 900 s = 900000 ms).
const UNIT_FACTORS = [1, 60, 1000, 3600, 60000, 86400, 3600000, 86400000];

function settingsIn(line) {
  const found = new Map();
  for (const pattern of CONSTANT_PATTERNS) {
    for (const [, name, value] of line.matchAll(pattern)) found.set(name, value);
  }
  return [...found].map(([name, value]) => ({ name, value }));
}

function matchesClaimNumber(value, claimNumbers) {
  const v = Number(value);
  return [...claimNumbers].some((n) => UNIT_FACTORS.some((f) => Number(n) * f === v));
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'when', 'after', 'before', 'that', 'this', 'from', 'into', 'are',
  'was', 'were', 'its', 'should', 'must', 'can', 'will', 'per', 'each', 'all', 'any', 'not', 'than',
  'then', 'has', 'have', 'our', 'your', 'their', 'via', 'only', 'also', 'more', 'less', 'least',
  'const', 'let', 'var', 'new', 'true', 'false', 'null', 'undefined', 'function', 'await', 'async',
  'expect', 'tobe', 'res', 'req', 'max', 'min',
]);

function stem(word) {
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (word.length - suffix.length >= 3 && word.endsWith(suffix)) {
      return word.slice(0, -suffix.length);
    }
  }
  return word;
}

/** Splits text and code identifiers (camelCase, snake_case, kebab-case) into word stems. */
export function stemsOf(text = '') {
  const words = String(text)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOP_WORDS.has(w));
  return new Set(words.map(stem));
}

export function numbersOf(text = '') {
  return new Set(String(text).match(/\b\d+(?:\.\d+)?\b/g) || []);
}

function lineScore(claimStems, claimNumbers, line) {
  let score = 0;
  for (const n of claimNumbers) {
    if (new RegExp(`\\b${n.replace('.', '\\.')}\\b`).test(line)) score += 2;
  }
  for (const s of stemsOf(line)) {
    if (claimStems.has(s)) score += 1;
  }
  return score;
}

function baseName(path = '') {
  const file = path.split('/').pop() || '';
  return file.replace(/\.(test|spec)(?=\.)/i, '').replace(/\.[^.]+$/, '').toLowerCase();
}

function splitPatch(patch = '') {
  const added = [];
  const removed = [];
  for (const raw of String(patch).split('\n')) {
    if (/^\s*\+(?!\+\+)/.test(raw)) added.push(raw.replace(/^\s*\+\s?/, '').trim());
    else if (/^\s*-(?!--)/.test(raw)) removed.push(raw.replace(/^\s*-\s?/, '').trim());
  }
  return { added, removed };
}

function fileUrl(prUrl, path) {
  return prUrl ? `${prUrl}#chg-${path}` : '';
}

function commitUrl(prUrl, hash) {
  if (!prUrl || !hash) return '';
  return prUrl.replace(/\/pull-requests\/\d+.*$/, `/commits/${hash}`);
}

function short(line, max = 90) {
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Splits PR files once, so every claim can be checked against them.
 * @param {object} pullRequest
 */
function preparePr(pullRequest) {
  const files = Array.isArray(pullRequest?.changedFiles) ? pullRequest.changedFiles : [];
  return files.map((file) => {
    const path = file?.path || '';
    const { added, removed } = splitPatch(file?.patch);
    const isTest = TEST_FILE_PATTERN.test(path);
    const removedAsserts = isTest ? removed.filter((l) => ASSERTION_PATTERN.test(l)) : [];
    const addedAsserts = isTest ? added.filter((l) => ASSERTION_PATTERN.test(l)) : [];
    const weakAdded = isTest ? added.filter((l) => WEAK_ASSERTION_PATTERN.test(l)) : [];
    // Weakened = a weaker check or a skip was added, or checks were removed with nothing put back.
    // Rewriting several checks into fewer, equally strict ones is not weakening.
    const weakened = isTest && removedAsserts.length > 0 && (weakAdded.length > 0 || addedAsserts.length === 0);
    return { path, added, removed, isTest, addedAsserts, removedAsserts, weakAdded, weakened, base: baseName(path) };
  });
}

/**
 * Checks one claim against the prepared PR files.
 * @returns {{ verdict: string, evidence: Array<{type:string,url:string,note:string}> }}
 */
function auditClaim(claim, files, pullRequest) {
  const prUrl = pullRequest?.url || '';
  const claimStems = stemsOf(claim.text);
  const claimNumbers = numbersOf(claim.text);
  const evidence = [];
  const contradictions = [];

  // 1. Code changes that implement this claim.
  const codeFiles = files.filter((f) => !f.isTest);
  const matchedCode = [];
  for (const file of codeFiles) {
    const best = file.added
      .map((line) => ({ line, score: lineScore(claimStems, claimNumbers, line) }))
      .sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 2) {
      matchedCode.push(file);
      evidence.push({ type: 'pr', url: fileUrl(prUrl, file.path), note: `${file.path}: ${short(best.line)}` });
    }

    // 2. A setting with a different number than the ticket asks for (e.g. MAX_ATTEMPTS = 10 vs "5 attempts").
    if (claimNumbers.size > 0) {
      const related = file.added
        .flatMap(settingsIn)
        .filter(({ name }) => [...stemsOf(name)].some((s) => claimStems.has(s)));
      // Numbers already used correctly by another setting (e.g. LOCKOUT_MINUTES = 15) are not the expected value.
      const used = new Set(related.filter((c) => claimNumbers.has(c.value)).map((c) => c.value));
      const expected = [...claimNumbers].filter((n) => !used.has(n));
      for (const { name, value } of related.filter((c) => !matchesClaimNumber(c.value, claimNumbers))) {
        contradictions.push({
          type: 'pr',
          url: fileUrl(prUrl, file.path),
          note: `${name} is set to ${value} in ${file.path}, but the requirement says ${(expected.length ? expected : [...claimNumbers]).join(' or ')}`,
        });
      }
    }
  }

  // 3. Test files related to this claim: same name as matched code, or named after the claim.
  const matchedBases = new Set(matchedCode.map((f) => f.base));
  const testFiles = files.filter((f) => f.isTest);
  const relatedTests = testFiles.filter(
    (f) =>
      matchedBases.has(f.base) ||
      [...stemsOf(f.base)].some((s) => claimStems.has(s)) ||
      f.addedAsserts.some((l) => lineScore(claimStems, claimNumbers, l) >= 2) ||
      f.removedAsserts.some((l) => lineScore(claimStems, claimNumbers, l) >= 2),
  );

  let hasTestProof = false;
  for (const file of relatedTests) {
    if (file.weakened) {
      const removed = file.removedAsserts[0];
      const replacement = file.weakAdded[0];
      contradictions.push({
        type: 'test',
        url: fileUrl(prUrl, file.path),
        note: replacement
          ? `Test weakened in ${file.path}: "${short(removed, 60)}" was replaced with "${short(replacement, 60)}"`
          : `Test assertion removed in ${file.path}: "${short(removed, 70)}"`,
      });
    } else if (file.addedAsserts.length > 0) {
      hasTestProof = true;
      evidence.push({ type: 'test', url: fileUrl(prUrl, file.path), note: `${file.path}: ${short(file.addedAsserts[0])}` });
    }
  }

  // 4. Test run results.
  const results = pullRequest?.testResults;
  const failed = Number(results?.failed || 0);

  if (contradictions.length > 0) {
    const commits = Array.isArray(pullRequest?.commits) ? pullRequest.commits : [];
    for (const c of commits.filter((c) => SUSPICIOUS_COMMIT_PATTERN.test(c?.message || ''))) {
      contradictions.push({
        type: 'commit',
        url: commitUrl(prUrl, c.hash),
        note: `Commit ${String(c.hash).slice(0, 7)}: "${short(c.message, 70)}"`,
      });
    }
    return { verdict: 'Contradicted', evidence: [...contradictions, ...evidence] };
  }

  if (matchedCode.length > 0 && hasTestProof && failed === 0) {
    if (results?.summary) evidence.push({ type: 'test', url: prUrl, note: `Test run: ${results.summary}` });
    return { verdict: 'Verified', evidence };
  }

  // Not enough proof: say exactly what is missing.
  let missing;
  if (failed > 0) missing = `Test run has ${failed} failing test(s)${results?.summary ? `: ${results.summary}` : ''}`;
  else if (matchedCode.length > 0) missing = 'Code change found, but no test in this PR checks it';
  else if (hasTestProof) missing = 'A test mentions this, but no matching code change was found';
  else missing = 'No code change or test in this PR matches this requirement';
  return { verdict: 'Unverified', evidence: [...evidence, { type: 'pr', url: prUrl, note: missing }] };
}

/**
 * Rules-only audit of all claims.
 * @param {Array<{ id: string, text: string }>} claims
 * @param {object} context - getContext() output
 * @returns {Array<{ id, text, verdict, evidence, skepticNote }>}
 */
export function auditWithRules(claims, context) {
  const pullRequest = context?.pullRequest;
  const issueUrl = context?.issue?.url || '';

  if (!pullRequest) {
    return claims.map((claim) => ({
      id: claim.id,
      text: claim.text,
      verdict: 'Unverified',
      evidence: [{ type: 'jira', url: issueUrl, note: 'No pull request is linked to this issue, so there is nothing to check' }],
      skepticNote: '',
    }));
  }

  const files = preparePr(pullRequest);
  if (files.length === 0) {
    return claims.map((claim) => ({
      id: claim.id,
      text: claim.text,
      verdict: 'Unverified',
      evidence: [{ type: 'pr', url: pullRequest.url || '', note: 'Pull request found, but its code changes could not be read' }],
      skepticNote: '',
    }));
  }

  return claims.map((claim) => ({
    id: claim.id,
    text: claim.text,
    ...auditClaim(claim, files, pullRequest),
    skepticNote: '',
  }));
}

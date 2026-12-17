/**
 * Model-call layer: the one place where Verdict talks to an AI model.
 *
 * A Forge backend function cannot call a Rovo agent and get an answer back (no such API today),
 * so AI calls go through a pluggable `askModel(text)` function. AI is OFF by default:
 *   VERDICT_AI=off        -> no AI calls; agents use their rules only (free)
 *   VERDICT_AI=forge-llm  -> reserved for Forge LLM once the team approves it (needs @forge/llm
 *                            in package.json and the llm module in manifest.yml, both Ayesha's files)
 * OWNER: Tayyab
 */

let askModelImpl = null;

/** True when an AI model is switched on and connected. */
export function isAiEnabled() {
  const mode = String(process.env.VERDICT_AI || 'off').trim().toLowerCase();
  return mode !== 'off' && mode !== '' && typeof askModelImpl === 'function';
}

/**
 * Connects the function that sends text to the model and returns its text reply.
 * @param {(text: string) => Promise<string>} fn
 */
export function setAskModel(fn) {
  askModelImpl = fn;
}

/**
 * Pulls the JSON out of a model reply (handles ```json fences and text around it).
 * @param {string} reply
 * @returns {any}
 */
export function parseModelJson(reply) {
  if (typeof reply !== 'string') throw new Error('Model reply was not text');
  let text = reply.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start === -1 || end < start) throw new Error('No JSON found in model reply');
  return JSON.parse(text.slice(start, end + 1));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Model call timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Sends a prompt + data to the model and returns parsed JSON.
 * Tries 3 times in total (up to 2 retries) on a failed call, a timeout or bad JSON.
 * @param {string} prompt
 * @param {object} input
 * @param {{ tries?: number, timeoutMs?: number, askModel?: (text: string) => Promise<string> }} [options]
 * @returns {Promise<any>}
 */
export async function callModel(prompt, input, options = {}) {
  const { tries = 3, timeoutMs = 20000, askModel = askModelImpl } = options;
  if (typeof askModel !== 'function') {
    throw new Error('No AI model is connected (VERDICT_AI is off)');
  }

  const text = `${prompt}\n\nReply with JSON only. No explanation, no markdown.\n\nDATA:\n${JSON.stringify(input)}`;
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      return parseModelJson(await withTimeout(askModel(text), timeoutMs));
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Model call failed after ${tries} tries: ${lastError.message}`);
}

/**
 * Kept for Hina's Contract and Skeptic agents, which still call it.
 * Uses the model when AI is on; otherwise returns a stub so the rules-based agents keep working.
 * @param {object} params
 * @param {string} params.role - contract | auditor | skeptic
 * @param {string} params.prompt
 * @param {object} params.payload
 * @returns {Promise<{ ok: boolean, role: string, output: object }>}
 */
export async function invokeRovoModel({ role, prompt, payload }) {
  if (!isAiEnabled()) {
    return { ok: true, role, output: { stub: true, note: `AI is off; rules only for role=${role}` } };
  }
  try {
    return { ok: true, role, output: await callModel(prompt, payload) };
  } catch (error) {
    return { ok: false, role, output: { error: error.message } };
  }
}

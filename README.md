# Verdict

**Verdict** is an Atlassian Forge app built for **Codegeist 2026** (*Apps for Software Teams*, targeting Best Rovo Agents, Best MCP, Best Marketplace, and Teamwork Graph).

Verdict checks whether a Jira issue marked **Done** is genuinely done. It gathers context from the Jira issue, its linked Confluence specification, and its Bitbucket Pull Request (diff, commits, and test results), runs a multi-stage verification pipeline, and returns a structured verdict per acceptance criterion:

- **Verified** — implemented and backed by passing, intact evidence.
- **Unverified** — missing or insufficient PR/test evidence.
- **Contradicted** — PR behavior or tests directly conflict with the criterion.
- **Spec-Defect** — the acceptance criteria themselves are ambiguous or contradictory.

Verdict also performs deterministic checks for **tampering** (tests or acceptance criteria modified or weakened in the same PR) and **drift** (criteria edited after work started, or Done set before the PR merged), publishes a **Confluence evidence ledger** page, can **block the Jira Done transition** via a workflow validator, and exposes a **Rovo MCP tool** (`verify_before_done`) so external coding agents can self-check before claiming done.

## Architecture & Ownership

| Folder / File | Owner | Responsibility |
| --- | --- | --- |
| `manifest.yml` | **Ayesha** | All Forge modules, scopes, queues, Rovo agent, MCP, and handlers (request changes, do not edit directly) |
| `src/index.js` | **Ayesha** | Single export barrel for all Forge handlers |
| `src/integrations/` | **Ayesha** | Only files allowed to call Atlassian APIs (`jira.js`, `confluence.js`, `bitbucket.js`, `teamworkGraph.js`, `getContext.js`) |
| `src/core/` | **Ayesha** | Async queue dispatch (`runVerdict.js`, `queue.js`), Forge KVS storage (`storage.js`), Confluence ledger (`ledger.js`), demo seeder (`sampleProject.js`) |
| `src/gate/doneGate.js` | **Ayesha** | `jira:workflowValidator` handler for the Done transition gate |
| `src/mcp/verifyBeforeDone.js` | **Ayesha** | `rovo:mcp` `verify_before_done` tool handler |
| `src/rovo/agentActions.js` | **Ayesha** | `rovo:agent` action handlers |
| `src/resolvers/index.js` | **Ayesha** | Custom UI backend resolver (only door from UI to backend) |
| `src/shared/` | **Hina** | Shared verdict schema & validator, constants, and sample fixtures |
| `src/agents/` | **Hina + Tayyab** | Pipeline orchestration (`verify.js` - Tayyab), `auditorAgent.js` + `auditorRules.js` (Tayyab), `model.js` (Tayyab), `fakeVerify.js` (Tayyab), `contractAgent.js` (Hina), `skepticAgent.js` (Hina), `driftAgent.js` (Hina), `tamper.js` (Hina), `confidence.js` (Hina) |
| `static/panel/` | **Shiza** | React + Vite Custom UI (`IssuePanel`, `AdminSettings`, components, `MOCK` fixture mode) |
| `test/` | **Hina + Tayyab** | Vitest unit tests (`schema`, `tamper`, `drift` - Hina; `auditor`, `fakeVerify` - Tayyab) and gold evaluation cases (Hina) |

## Setup

Prerequisite: Node.js 20 or later (`node --version`).

1. Install the Forge CLI:
   npm install -g @forge/cli
   forge --version
2. Create an API token at https://id.atlassian.com/manage/api-tokens
   (name it codegeist26) and copy it.
3. Log in:
   forge login          # Atlassian email + paste the API token
4. Provision the free development site (Jira, Confluence, JSM,
   Rovo Enterprise, Studio + seeded demo data, 90 days):
   forge site provision
   Note: only one active provisioned site per account. Each teammate
   provisions their own.
5. Verify on the printed site URL: Jira loads and you can create an issue,
   Confluence loads at /wiki, and Rovo Chat is available.
6. Install dependencies and run:
   npm install
   forge register       # Ayesha only — writes the official app ID
   forge deploy
   forge install --demo-site
   forge tunnel         # live local development

## Team setup (who needs what)
- Ayesha: all of the above.
- Shiza: no Forge needed. cd static/panel && npm install && npm run dev
  with MOCK=true.
- Hina: no Forge needed. npm install && npx vitest.
- Tayyab: no Forge needed for the pipeline. npm install && npx vitest.

## Warning
`forge register` writes its own app ID into manifest.yml. Only Ayesha's app
ID is committed. If anyone else registers, revert that manifest change
before pushing.

## Agent pipeline (Tayyab)

`verify(context)` runs the agents in order and returns one verdict that matches `src/shared/schema.js`:

1. **Contract Agent** (Hina) turns the acceptance criteria into claims.
2. **Auditor Agent** (Tayyab) checks each claim against the PR's code changes, test changes, commits and test results.
3. **Skeptic Agent** (Hina) challenges the result; tamper, drift and confidence rules set the gate.

### What the Auditor catches

The Auditor works with plain rules first (`auditorRules.js`), so it is free, needs no AI and gives the same answer every time:

- **Wrong settings:** the ticket says 5 attempts but the code sets `MAX_ATTEMPTS = 10`. Units are understood (15 minutes = `900000` ms), and loop counters or ordinary object fields are ignored.
- **Weakened tests:** a check replaced by a weaker one (`toBe(423)` → `toBeGreaterThanOrEqual(400)`), a skipped test, or checks deleted with nothing put back.
- **Failing test runs**, and **suspicious commits** such as "adjust test to pass CI".
- **Proof:** a claim is Verified only when matching code AND a matching test are found and no test fails. Otherwise it is Unverified, with a note saying exactly what is missing.

Every piece of evidence links to the PR file (`…/pull-requests/42#chg-<path>`) or the commit.

On the demo ticket (`src/shared/fixtures/context.sample.json`, PROJ-12) the lockout claim comes out **Contradicted** with three pieces of evidence: the wrong `MAX_ATTEMPTS`, the weakened test and the "adjust threshold test to pass CI" commit.

### Switches (environment variables)

| Variable | Default | What it does |
| --- | --- | --- |
| `VERDICT_FAKE` | off | `true` makes `verify()` return an example verdict straight away, with no agents. Picked by issue key: PROJ-10 pass, PROJ-12 contradicted, PROJ-19 spec-defect; other keys always get the same one of the three. On Forge: `forge variables set VERDICT_FAKE true` |
| `VERDICT_AI` | off | Turns on the AI layer in `model.js`. Off = rules only (free). The AI can never overrule a Contradicted finding, and if it fails the rules answer stands. |

### Errors

`verify()` never throws. On failure it returns a schema-valid verdict with `status: "error"` and the message in an `error` field (not in `specDefects`).

### Model layer and Rovo

A Forge backend function cannot call a Rovo agent and get an answer back (there is no such API today), so `model.js` sends AI calls through a pluggable `askModel()` with 3 tries, a 20-second timeout and JSON clean-up. AI stays off until the team chooses a model (for example Forge LLM). `invokeRovoModel()` is kept so the Contract and Skeptic agents keep working.

### Tests

`test/auditor.test.js` (27 tests) and `test/fakeVerify.test.js` (8 tests) cover the demo ticket, the gold cases, false-alarm cases, the AI switch and error handling.

On Windows, `npm test` and `npm run lint` fail if the folder path contains `&` (for example "Inovix & Co"). Run them directly instead:

```
node node_modules/vitest/vitest.mjs run
ESLINT_USE_FLAT_CONFIG=false node node_modules/eslint/bin/eslint.js src test
```

### Needs from others

- **Ayesha:** `getPullRequest()` in `bitbucket.js` returns `changedFiles: []`, so on a real site the Auditor has no code changes to read. It needs the PR diff (path + patch per file).
- **Shiza:** the panel reads the error message from `specDefects[0]`; it should read `verdict.error` first.

## Additional Documentation

- [Judge Setup Guide](docs/JUDGE_SETUP.md) — step-by-step installation on an empty Atlassian site.
- [Demo Script](docs/DEMO_SCRIPT.md) — 5-minute walkthrough script for Codegeist 2026.

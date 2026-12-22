# testlens

**Zero-LLM test quality & AST mutation oracle analyzer for developers and AI coding agents.**

100% local execution with zero paid APIs or cloud dependencies. Built on the TypeScript Compiler AST (`typescript`), a string- and comment-aware Python structural parser, isolated temp-sandbox mutation execution, and pre-fix git baseline verification.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Agent Skills Standard](https://img.shields.io/badge/Agent_Skills-SKILL.md-black.svg)](./SKILL.md)
[![SARIF 2.1.0](https://img.shields.io/badge/SARIF-2.1.0-38bdf8.svg)](./docs/ci-integration.md)
[![Zero Paid APIs](https://img.shields.io/badge/paid_APIs-0-34d399.svg)](#architecture)

---

## Why `testlens`?

Modern AI coding agents and fast-moving teams often ship test suites that report **100% passing** while leaving production bugs undetected ("green test theater"):

1. **Assertionless & weak smoke tests** (`TL-NOASSERT-001`, `TL-WEAK-001`) — tests that execute functions or only check `assert.ok(res)` / `.toBeDefined()` without asserting exact computed values.
2. **Swallowed `try/catch` error tests** (`TL-CATCH-001`) — tests asserting exceptions inside `catch (err)` without `assert.fail()` inside `try`: if the tested function silently stops throwing, the test passes green.
3. **Unawaited async rejections** (`TL-ASYNC-001`) — `assert.rejects(...)` or `expect(...).rejects.toThrow(...)` called without `await` or `return`, letting failing promises pass silently.
4. **Mock theater & tautologies** (`TL-MOCK-001`, `TL-TAUT-001`) — tests that mock the unit under test, mirror literal stub outputs, verify only mock call counts, or assert `x === x`.
5. **Surviving bugs under real mutations** (`testlens mutate`) — tests that appear thorough on paper yet fail to kill trivial AST mutations (`<` to `<=`, `&&` to `||`, `*` to `/`, `-` to `+`).
6. **Non-reproducing regression tests** (`testlens verify-repro`) — bug-fix tests that still pass even when executed against the pre-fix code (`ALWAYS_GREEN_THEATER`).

`testlens` inspects the tests themselves deterministically — no LLM grades another LLM.

---

## Quick Start

```bash
git clone https://github.com/md1qamar/testlens.git
cd testlens
npm install
npm run build
```

Run the self-contained demo (`testlens demo`) to watch `testlens` expose green test theater (40% mutation score) and verify a hardened suite (100/100 integrity score, 100% mutation score):

```bash
node dist/cli.js demo --no-color
```

<details>
<summary>Verified CLI output from <code>node dist/cli.js demo --no-color</code></summary>

```text
=== 1. Green Test Theater (All Tests Pass, Low Oracle & Surviving Mutants) ===
testlens v0.1.0 :: FAIL (Test Integrity 59/100, Grade D)
Scope: 1 test file(s), 3 test(s), 1 source file(s) | Time: 101ms
Oracles: strong=2, weak=1, mock=0 | avgDensity=1.59/10LOC | mockRatio=0
Coverage: exportedSymbols=1/1 | skipped=0, focused=0, assertionless=0
Counts: critical=2, high=0, medium=1, low=0 | failOn=high, minScore=70

[CRITICAL] TL-CATCH-001 test/billing.test.mjs:11:3
  try/catch error test "rejects invalid price via unguarded try/catch" lacks a fail guard in the try block — if the tested call stops throwing, this test silently passes
  > try {
  fix: Replace try/catch with `assert.throws(...)`, `await assert.rejects(...)`, or `await expect(...).rejects.toThrow(...)`, or add `assert.fail(...)` at the end of the try block.
[CRITICAL] TL-ASYNC-001 test/billing.test.mjs:19:3
  Async assertion in "unawaited async rejection check" is neither awaited nor returned — promise failures can pass silently
  > assert.rejects(async () => computeDiscountedTotal(10, 0, false), /Invalid/);
  fix: Prefix the assertion with `await` (inside an `async` test) or `return` the promise.
[MEDIUM] TL-WEAK-001 test/billing.test.mjs:5:1
  Test "smoke check billing without asserting exact total" relies solely on 1 weak existence/truthiness assertion(s) without checking exact output
  > test('smoke check billing without asserting exact total', () => {
  fix: Upgrade weak checks (toBeDefined/toBeTruthy/assert.ok) to exact structural or value assertions.

testlens mutate v0.1.0 :: FAIL (Mutation Score 40%, threshold >= 75%)
Command: node --test test/*.test.mjs | Baseline: PASS (493ms) | Total Time: 5511ms
Mutants: generated=10, evaluated=10, killed=4, timeout=0, survived=6, compileError=0, error=0

Surviving Mutants (6):
  [SURVIVED] M-cd0f9593 src/billing.mjs:2:13 (relational: < -> <=)
    before: if (price < 0 || quantity <= 0) {
    after:  if (price <= 0 || quantity <= 0) {
  [SURVIVED] M-f9e0f58a src/billing.mjs:5:26 (arithmetic: * -> /)
    before: const subtotal = price * quantity;
    after:  const subtotal = price / quantity;
  [SURVIVED] M-5cf3f330 src/billing.mjs:6:22 (logical: && -> ||)
    before: const rate = isVip && subtotal >= 100 ? 0.2 : 0;
    after:  const rate = isVip || subtotal >= 100 ? 0.2 : 0;
  [SURVIVED] M-5446abf1 src/billing.mjs:6:34 (relational: >= -> >)
    before: const rate = isVip && subtotal >= 100 ? 0.2 : 0;
    after:  const rate = isVip && subtotal > 100 ? 0.2 : 0;
  [SURVIVED] M-a7fdd538 src/billing.mjs:7:27 (arithmetic: * -> /)
    before: return Number((subtotal * (1 - rate)).toFixed(2));
    after:  return Number((subtotal / (1 - rate)).toFixed(2));
  [SURVIVED] M-32d46503 src/billing.mjs:7:32 (arithmetic: - -> +)
    before: return Number((subtotal * (1 - rate)).toFixed(2));
    after:  return Number((subtotal * (1 + rate)).toFixed(2));

=== 2. Hardened Test Suite (Zero Findings & High Mutation Kill Score) ===
testlens v0.1.0 :: PASS (Test Integrity 100/100, Grade A)
Scope: 1 test file(s), 2 test(s), 1 source file(s) | Time: 10ms
Oracles: strong=6, weak=0, mock=0 | avgDensity=6/10LOC | mockRatio=0
Coverage: exportedSymbols=1/1 | skipped=0, focused=0, assertionless=0
Counts: critical=0, high=0, medium=0, low=0 | failOn=high, minScore=70

No test-quality or oracle-strength issues detected.

testlens mutate v0.1.0 :: PASS (Mutation Score 100%, threshold >= 75%)
Command: node --test test/*.test.mjs | Baseline: PASS (1279ms) | Total Time: 8173ms
Mutants: generated=10, evaluated=10, killed=10, timeout=0, survived=0, compileError=0, error=0

All evaluated AST mutants were killed by the test suite.
```

</details>

---

## CLI Usage

### 1. Audit Test Quality (`testlens audit`)

Supports `node:test`, Vitest, Jest, Mocha/Chai, and Python (`pytest` / `unittest`), plus exported symbol coverage cross-referencing:

```bash
node dist/cli.js audit . --no-color
```

Verified self-audit on `testlens` itself:

```text
testlens v0.1.0 :: PASS (Test Integrity 100/100, Grade A)
Scope: 6 test file(s), 17 test(s), 14 source file(s) | Time: 504ms
Oracles: strong=121, weak=3, mock=0 | avgDensity=1.74/10LOC | mockRatio=0
Coverage: exportedSymbols=26/28 | skipped=0, focused=0, assertionless=0
Counts: critical=0, high=0, medium=0, low=0 | failOn=high, minScore=70

No test-quality or oracle-strength issues detected.
```

### 2. Run Isolated AST Mutation Testing (`testlens mutate`)

Mutates target `.ts`/`.js`/`.mjs` source files inside isolated temporary sandbox directories (never altering your working tree), supports parallel sandboxes (`--concurrency`), and scopes to changed git lines (`--diff`):

```bash
node dist/cli.js mutate . --target src/billing.ts --max-mutants 30 --min-mutation-score 75
node dist/cli.js mutate . --diff --min-mutation-score 80
```

### 3. Verify Pre-Fix Red-to-Green Regression Repros (`testlens verify-repro`)

Ensures a regression test fails when executed against pre-fix source code (`HEAD~1` or `--before-file`) and passes on the current fixed code:

```bash
node dist/cli.js verify-repro . --baseline HEAD~1 --test-cmd "node --test test/repro.test.mjs"
```

Verdicts:
- `RED_TO_GREEN_VERIFIED` — Test fails on pre-fix code and passes on HEAD.
- `ALWAYS_GREEN_THEATER` — Test still passes against pre-fix code (never reproduced the bug).
- `HEAD_FAILS` — Current tests fail on HEAD.

### 4. Combined CI Gate & Output Formats (`testlens gate`)

```bash
node dist/cli.js gate . --fail-on high --min-score 80 --format sarif --out .testlens/report.sarif
node dist/cli.js gate . --mutate --target src/core.ts --min-mutation-score 75
```

See the [GitHub Actions examples](./docs/ci-integration.md) for a PR summary, SARIF upload, and a combined audit and mutation gate.

---

## Rule Catalog

| Rule ID | Severity | Description |
| --- | --- | --- |
| `TL-NOASSERT-001` | critical | Test block executes with zero assertions (including delegated local helpers) |
| `TL-CATCH-001` | critical | `try/catch` error test lacks a fail guard inside `try` |
| `TL-ASYNC-001` | critical | Async `.rejects` / `.resolves` / `assert.rejects` call is neither awaited nor returned |
| `TL-TAUT-001` | high | Tautological self-comparison or literal-equals-literal assertion |
| `TL-MOCK-001` | high | Self-mocking unit under test, mirror-mocking stub literals, or call-count-only assertions |
| `TL-SKIP-001` | high | Skipped (`.skip`, `.todo`, `@pytest.mark.skip`) or focused (`.only`) tests |
| `TL-WEAK-001` | medium | Test relies solely on weak truthiness/existence assertions (`toBeDefined`, bare `assert.ok`) |
| `TL-FLAKY-001` | medium | Unseeded randomness, hardcoded ports, external network fetches, or sleep waits |
| `TL-SNAP-001` | low | Snapshot-only test with zero semantic invariant checks |
| `TL-UNCOV-001` | medium | Exported branching/throwing symbol never referenced in any test file |
| `TL-ERRPATH-001` | medium | Exported symbol throws/raises errors, but matching tests lack negative assertions |

---

## Architecture

- [`src/discovery.ts`](./src/discovery.ts) — Repository walker, test/source classifier, git-diff scoping, and test-command resolver.
- [`src/ts-test-auditor.ts`](./src/ts-test-auditor.ts) — TypeScript Compiler AST analyzer for `node:test`, Vitest, Jest, and Mocha/Chai with local assertion-helper resolution.
- [`src/py-test-auditor.ts`](./src/py-test-auditor.ts) — String- and comment-aware structural auditor for `pytest` and `unittest`.
- [`src/source-coverage.ts`](./src/source-coverage.ts) — Exported symbol & error-path coupling analyzer across TS/JS and Python sources.
- [`src/mutator.ts`](./src/mutator.ts) — Type-preserving TypeScript AST mutant generator and parallel isolated temp-sandbox runner.
- [`src/regression.ts`](./src/regression.ts) — Pre-fix baseline restorer and `RED -> GREEN` regression proof engine.
- [`src/formatters.ts`](./src/formatters.ts) — Terminal, JSON, Markdown, and SARIF 2.1.0 formatters.
- [`SKILL.md`](./SKILL.md) — Agent Skills integration protocol for AI coding agents.

---

## License

MIT License — Copyright (c) 2026 md1qamar. See [`LICENSE`](./LICENSE).

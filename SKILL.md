---
name: testlens
description: Zero-LLM test quality & AST mutation oracle analyzer for AI coding agents. Audits TypeScript/JavaScript and Python tests for assertionless tests, weak existence checks, unguarded try/catch error tests, unawaited async rejections, mirror mocking, and flakiness hazards; runs isolated AST mutation testing; and verifies regression tests actually fail on pre-fix code before passing on HEAD.
---

# testlens — Test Quality, AST Mutation & Repro Verification Gate

Run `testlens` whenever adding unit tests, fixing bugs, or claiming a test suite verifies behavior so green CI never hides test theater.

## Agent Verification Protocol

1. **Audit test suite oracle strength (TS/JS + Python)**:
   ```bash
   npx testlens audit . --fail-on high --min-score 80
   ```
   Fix every reported anti-pattern before completing your task:
   - `TL-NOASSERT-001`: Add observable behavioral assertions; never ship assertionless smoke tests.
   - `TL-CATCH-001`: Replace manual `try { ... } catch` blocks with `assert.throws`, `await assert.rejects`, `expect(...).rejects.toThrow`, or `pytest.raises` (or add `assert.fail` in `try`).
   - `TL-ASYNC-001`: Always `await` or `return` `assert.rejects` / `expect(...).rejects` / `expect(...).resolves`.
   - `TL-TAUT-001`: Replace literal or self-referential tautologies (`x === x`, `expect(true).toBe(true)`) with specification-derived expectations.
   - `TL-MOCK-001`: Do not mock the unit under test or mirror stubbed return literals without asserting real logic.
   - `TL-SKIP-001`: Remove `.skip`, `.only`, `.todo`, and `@pytest.mark.skip`.
   - `TL-WEAK-001`: Upgrade standalone `toBeDefined()` / `toBeTruthy()` / `assert.ok(x)` checks to exact structural/value assertions.
   - `TL-UNCOV-001` / `TL-ERRPATH-001`: Cover exported branching functions and throw/raise error paths.

2. **Prove tests kill real AST bugs via isolated mutation testing**:
   ```bash
   npx testlens mutate . --diff --min-mutation-score 75
   ```
   Or target a specific module:
   ```bash
   npx testlens mutate . --target src/billing.ts --max-mutants 30 --min-mutation-score 80
   ```
   Inspect any `SURVIVED` mutants and add assertions targeting those boundary conditions or branches.

3. **Verify bug-fix regression tests fail RED on pre-fix code and pass GREEN on HEAD**:
   ```bash
   npx testlens verify-repro . --baseline HEAD~1 --test-cmd "node --test test/bugfix.test.js"
   ```
   Never claim a regression test verifies a bug fix if `verify-repro` reports `ALWAYS_GREEN_THEATER`.

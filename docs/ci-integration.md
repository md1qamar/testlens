# Run testlens in GitHub Actions

Save each example you need as a separate YAML file under `.github/workflows/`.
These GitHub.com examples build the CLI from this repository's lockfile, as in
the [quick start](../README.md#quick-start). In another npm project with a
built `testlens` binary installed as a locked dev dependency, keep `npm ci`,
omit the CLI build and replace `node dist/cli.js` with `./node_modules/.bin/testlens`.

## Audit changed tests on a pull request

The default PR checkout is a merge commit. Its first parent (`HEAD^1`) is
the base revision. Fetch the history and name that parent explicitly:
`--diff` alone compares against `HEAD`, which can select **no tests** on a
clean runner. This checks whole changed test files, not just changed lines,
and skips source coverage. Use a full audit for changes to source alone.

```yaml
name: Test quality summary
on: pull_request
permissions:
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npm run build
      - name: Summarize changed tests and preserve the audit result
        run: |
          git rev-parse --verify HEAD^1 > /dev/null
          rc=0
          node dist/cli.js audit --diff --format markdown --diff-base HEAD^1 --fail-on high > "$RUNNER_TEMP/testlens.md" || rc=$?
          cat "$RUNNER_TEMP/testlens.md" >> "$GITHUB_STEP_SUMMARY"
          exit "$rc"
```

The summary remains visible if a high or critical finding or a score below
70 fails the audit. A passing audit returns 0; a failed audit returns 1.
Runtime errors can also return 1, so check the logs if the summary is empty.

## Upload a SARIF 2.1.0 report on a trusted push

Use this only for a trusted `main` branch. The report contains test-quality
findings. Only the upload job can write code scanning results. For private
or internal repositories, check [GitHub's eligibility requirements](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/integrate-with-existing-tools/upload-sarif-file):
the organization needs an eligible plan and GitHub Code Security enabled.

```yaml
name: Test quality SARIF
on:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  report:
    runs-on: ubuntu-latest
    outputs:
      audit_status: ${{ steps.audit.outputs.status }}
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npm run build
      - id: audit
        run: |
          test ! -e testlens.sarif
          rc=0
          node dist/cli.js audit --format sarif --out testlens.sarif || rc=$?
          test -s testlens.sarif
          echo "status=$rc" >> "$GITHUB_OUTPUT"
      - uses: actions/upload-artifact@v7
        with:
          name: testlens-report
          path: testlens.sarif
          if-no-files-found: error
  upload:
    needs: report
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read # Required for private repositories
      security-events: write
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/download-artifact@v8
        with:
          name: testlens-report
      - uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: testlens.sarif
          category: testlens
      - name: Fail if the audit failed
        if: needs.report.outputs.audit_status != '0'
        run: exit 1
```

`--out` writes a file as well as printing the report. The first job requires
a fresh, nonempty file. The second uploads it before enforcing the audit
result, so findings that fail the check can still be reported.

## Require both audit and mutation scores

This full-project check runs the project's tests, first unchanged and then
against mutations. Start with a working test script in `package.json` or
pass `--test-cmd` to select the command. The baseline must pass and there
must be eligible mutants to evaluate.

```yaml
name: Test quality gate
on: pull_request
permissions:
  contents: read
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npm run build
      - run: node dist/cli.js gate --mutate --min-score 70 --min-mutation-score 60
```

The gate requires a Test Integrity score of at least 70, no high or critical
findings (the default `--fail-on high`), and a mutation score of at least 60%.
Make the `gate` check required in your branch rules to block merges on failure.

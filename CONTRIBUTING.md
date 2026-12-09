# Contributing to testlens

Use Node.js 20 or later and npm. From the repository root, run:

```sh
npm install
npm run build
```

Keep testlens deterministic and local. Changes and test fixtures should not require paid APIs, credentials, or cloud services.

Before opening a pull request, run:

```sh
npm run typecheck
npm test
node dist/cli.js demo --no-color
```

The demo uses the bundled example and does not need an external project. For a CLI behavior change, add or update a local test and update the README if any flags changed. In bug reports, use a minimal example with no private code or data.

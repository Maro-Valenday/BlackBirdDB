# Contributing

BlackBirdDB is developed under GPL-3.0-only. Contributions should include the
tests and documentation needed to explain the behavior being changed.

## Local setup

- Node.js 24 or newer
- npm

From a clean checkout, install the locked dependencies:

```sh
npm ci
```

## Tests

Run the public suite before opening a change:

```sh
npm test
```

For changes to optional integrations, run the integration profile and record
any missing prerequisites it reports:

```sh
npm run test:integration
```

Run the complete candidate suite when the required integration source and host
prerequisites are available:

```sh
npm run test:all
```

Every Node test file must appear exactly once in `tests/test-profiles.json`.
Place portable public behavior in the public profile. Place tests that require
optional integration source or host prerequisites in the integration profile.
The full profile must report blocked suites explicitly; do not remove or
silently skip a test to make a command pass.

## Pull requests

Use a focused branch from `main` and open a pull request. Describe the behavior
changed, the reason, and the verification commands and results. Do not include
local databases, generated reports, credentials, or personal host
configuration.

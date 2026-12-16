# Public release 0.1.0

- Use a single default branch, committed plugin and a Chrome artifact built by Actions.
- Keep wire version 2 and Adapter schema version 3 independent of the release number.
- Before publishing, check [dependencies](../../../TECH_STACK.md), versions, credentials, local paths, [tests](../../TESTING.md) and plugin reproducibility.
- After publishing, verify the first Actions run and install from GitHub with separate client profiles. Check the release number in Chrome and browser_status.

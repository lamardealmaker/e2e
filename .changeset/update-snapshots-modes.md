---
'e2e': patch
'@e2e-dev/core': patch
---

`updateSnapshots` in `e2e.config.ts` and `e2e run --update-snapshots [mode]` choose which stored screenshots `toHaveScreenshot` writes: `all`, `changed`, `missing`, or `none`. The defaults are what they were: `missing` on your machine, `none` in CI, and `changed` for a bare `-u`. `updateSnapshots: 'none'` stops a local run from writing a missing screenshot into the project, and `--update-snapshots all` rewrites every screenshot a run compares. After `-u`, a word that is a mode is read as the mode and a word that is neither a mode nor a path is refused, so put a folder named `all` or `none` before the flag. [updateSnapshots](https://e2e.com/docs/reference/config#updatesnapshots)

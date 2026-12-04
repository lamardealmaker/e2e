---
'e2e': patch
'@e2e-dev/core': patch
---

`toHaveScreenshot` in `e2e.config.ts` sets the tolerance of every screenshot comparison once: `toHaveScreenshot: { maxDiffPixelRatio: 0.01 }`. It takes `threshold`, `maxDiffPixels`, and `maxDiffPixelRatio`, and a call's own tolerance replaces it. [toHaveScreenshot](https://e2e.com/docs/reference/config#tohavescreenshot)

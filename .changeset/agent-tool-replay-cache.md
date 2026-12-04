---
"e2e": patch
"@e2e-dev/core": patch
"@e2e-dev/mobile": patch
---

A cached step that calls a project tool, including the `mobileTools()` device tools, now replays without calling the model. The cached run calls the tool again with the same input, and goes on when the tool returns what it did before or new values only where later actions used them, such as a one-time code. [Cached runs](https://e2e.com/docs/tools#cached-runs)

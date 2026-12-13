# Third-Party Notices

The MIT License in this repository applies only to Scry code whose copyright is owned by this project's contributors. It does not replace the licenses or service terms of third-party software.

On Linux, the full Chromium notices are distributed as `LICENSES.chromium.html.gz` next to the Scry executable. Use `gzip -dc LICENSES.chromium.html.gz > chromium-notices.html` to read them in a browser.

Scry directly integrates with the following Provider packages:

- `@anthropic-ai/claude-agent-sdk` — Copyright Anthropic PBC. Use is subject to Anthropic's legal agreements: <https://code.claude.com/docs/en/legal-and-compliance>.
- `@qoder-ai/qoder-agent-sdk` — Copyright Qoder. Use is governed by the Qoder Product Service Terms: <https://qoder.com/product-service>.
- `@opencode-ai/sdk` — distributed under the MIT License.

## T3 Code incremental Markdown parser and handoff budgeting

`src/renderer/markdown-incremental.ts` is adapted from `apps/web/src/markdown-incremental.ts` in [T3 Code](https://github.com/pingdotgg/t3code/tree/7ac952c630ef8a60d14ca8f6a0c7adce33db4bae).

`src/main/conversation-handoff-budget.ts` adapts the budgeting and intact-entry selection algorithm from `packages/provider-core/src/server/handoffBudget.ts` at the same pinned commit. Scry supplies its own serialized input cost and run-scoped retrieval transport.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Pierre file tree and diff renderer

Scry bundles `@pierre/diffs` 1.6.4 and `@pierre/trees` 1.0.0-beta.6 from [Pierre](https://github.com/pierrecomputer/pierre), under Apache-2.0. The complete license, upstream notices (including the trees headless-tree attribution), and bundled dependency licenses are preserved in [third-party/pierre](third-party/pierre/README.md) and included in the App archive.

## Open Artifacts

Scry bundles the Open Artifacts runtime, harness kit and protocol from [Open Artifacts](https://github.com/openartifactsai/open-artifacts), copyright 2026 openartifactsai, under Apache-2.0. Their original LICENSE and NOTICE files are included in the respective `@openartifactsai` packages.

## Other dependencies

Other npm dependencies retain the license metadata and notices shipped by their respective authors. A source checkout does not include `node_modules`. Any future binary distribution must preserve all notices required by the exact dependency versions bundled in that release.

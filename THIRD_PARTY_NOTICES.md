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

## Inter Variable

Scry bundles Inter Variable 4.1 for Latin UI text. Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter). The files are unmodified and ship under the SIL Open Font License 1.1. The full license is in `src/renderer/fonts/OFL.txt` and is copied below so the packaged app carries it.

This Font Software is licensed under the SIL Open Font License, Version 1.1. This license is available with a FAQ at: http://scripts.sil.org/OFL

SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide development of collaborative font projects, to support the font creation efforts of academic and linguistic communities, and to provide a free and open framework in which fonts may be shared and improved in partnership with others.

The OFL allows the licensed fonts to be used, studied, modified and redistributed freely as long as they are not sold by themselves. The fonts, including any derivative works, can be bundled, embedded, redistributed and/or sold with any software provided that any reserved names are not used by derivative works. The fonts and derivatives, however, cannot be released under any other type of license. The requirement for fonts to remain under this license does not apply to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright Holder(s) under this license and clearly marked as such. This may include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the copyright statement(s).

"Original Version" refers to the collection of Font Software components as distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting, or substituting -- in part or in whole -- any of the components of the Original Version, by changing formats or by porting the Font Software to a new environment.

"Author" refers to any designer, engineer, programmer, technical writer or other person who contributed to the Font Software.

PERMISSION AND CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software, to use, study, copy, merge, embed, modify, redistribute, and sell modified and unmodified copies of the Font Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components, in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled, redistributed and/or sold with any software, provided that each copy contains the above copyright notice and this license. These can be included either as stand-alone text files, human-readable headers or in the appropriate machine-readable metadata fields within text or binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font Name(s) unless explicit written permission is granted by the corresponding Copyright Holder. This restriction only applies to the primary font name as presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font Software shall not be used to promote, endorse or advertise any Modified Version, except to acknowledge the contribution(s) of the Copyright Holder(s) and the Author(s) or with their explicit written permission.

5) The Font Software, modified or unmodified, in part or in whole, must be distributed entirely under this license, and must not be distributed under any other license. The requirement for fonts to remain under this license does not apply to any document created using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE FONT SOFTWARE.

## Croner

Scry depends on `croner` 11.2.0 (npm) for cron schedule evaluation, distributed under the MIT License, Copyright (c) 2015-2026 Hexagon <github.com/Hexagon>. The app bundle includes the package's LICENSE with the bundled dependency.

## Other dependencies

Other npm dependencies retain the license metadata and notices shipped by their respective authors. A source checkout does not include `node_modules`. Any future binary distribution must preserve all notices required by the exact dependency versions bundled in that release.

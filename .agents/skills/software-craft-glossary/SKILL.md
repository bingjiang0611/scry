---
name: software-craft-glossary
description: Named software-craft and game-dev concepts for building and reviewing better software and games — UX perception, interaction feel, input forgiveness, layout and visual stability, copy clarity, accessibility, resilience, concurrency, consistency, real-time multiplayer/netcode, verification, performance, product judgment, game feel, loops, world guidance, audio, and real-time graphics/rendering. Use when a problem needs the right vocabulary, when prompting or reviewing UX, gameplay, rendering, or architecture tradeoffs, or when a named concept can sharpen design and implementation decisions. In Scry, also use immediately when the user reports 界面卡顿、操作手感怪、页面选项太复杂、局部报错拖垮全站，或怀疑测试假通过。Pick 1–3 matching concepts, implement their moves in code, and explain the changes in plain Chinese.
argument-hint: "[problem, surface, or term]"
triggers: [user, model]
---

# Software Craft Glossary

Use this skill as a vocabulary-driven design and review lens. The goal is not to sprinkle jargon into answers. The goal is to find the precise named concept that makes a tradeoff visible, then apply it plainly.

## Operating rules

1. **Start from the user's problem, not from the glossary.** Identify the surface, failure, feeling, invariant, visual artifact, or measurement concern.
2. **Load only the relevant section file.** Do not read the whole glossary for a narrow question.
3. **Use at most 1–3 concepts in a reply unless the user asks for a broad audit.** Precision beats volume.
4. **Define terms in plain language when you use them.** Never assume the user knows the jargon.
5. **Separate adjacent concepts.** Example: perceived latency is not actual latency; safety is not liveness; graceful degradation is not optimistic UI; coyote time is not jump buffering; client-side prediction is not lag compensation; shadow acne is not peter-panning.
6. **Convert concepts into decisions.** For each concept, use its diagnostic questions, design moves, and verification notes rather than stopping at the definition. For game feel, simulation, audio, and real-time rendering work, translate named concepts into concrete tunable parameters, budgets, or captures — grace-window milliseconds, fixed-timestep Hz, frame-time p99 budget, tone-mapping/exposure order, or A/B captures — rather than vague adjectives.
7. **Do not invent meanings.** If a term is missing or uncertain, say so and add it only after checking a reliable source.
8. **When implementation or review is requested, load the specialist skill when available**: `scry-design-system` for interface style and UX copy, `scry-performance-climb` for measured performance work, `modern-web-guidance` for HTML/CSS/Web API guidance, and `review-kit-quick` before commit. Follow the target project's own conventions and verify with real evidence.

## Scry user-feedback workflow

When the user reports one of these problems — 界面卡顿、操作手感怪、页面选项太复杂、局部报错拖垮全站，或怀疑测试假通过 — follow this loop every time:

| User feedback | Start with these term files | Typical concepts |
|---|---|---|
| 界面卡顿 / 操作不跟手 / 页面掉帧 | `terms/ux/perception-and-cognition.md`, `terms/ux/async-states-and-feedback.md`, `terms/ux/layout-stability.md`, `terms/systems/performance-and-resource-flow.md`, `terms/graphics/frame-pacing-and-engine-performance.md` | Perceived latency, Response time limits, Doherty threshold, Optimistic UI, Skeleton screen, Cumulative Layout Shift (CLS), Tail latency, Frame budget, Frame pacing |
| 操作手感怪 | `terms/ux/interaction-and-motion.md`, `terms/ux/input-forgiveness-and-errors.md`, `terms/ux/accessibility-and-inclusion.md` | Hitstop, Overshoot, Easing curves, Input buffering, Hysteresis, Undo, Undo over confirm, Error prevention and recovery |
| 页面选项太复杂 | `terms/ux/navigation-and-information-architecture.md`, `terms/ux/perception-and-cognition.md`, `terms/ux/visual-consistency-and-density.md`, `terms/ux/copy-and-content-clarity.md` | Progressive disclosure, Hick's law, Cognitive load, Sensible defaults, Recognition over recall, Information density |
| 局部报错拖垮全站 | `terms/resilience/failure-design-and-flow-control.md`, `terms/ux/async-states-and-feedback.md`, `terms/ux/input-forgiveness-and-errors.md` | Fault isolation, Graceful degradation, Circuit breaker, Timeout, Retry with backoff and jitter, Rollback, Stale-while-revalidate |
| 怀疑测试假通过 | `terms/logic-and-measurement/truth-evidence-and-metrics.md`, `terms/logic-and-measurement/verification-and-quality.md` | Vacuously true, False positive, Regression gates, Property-based testing, Fuzzing, Visual regression testing |

Required loop:

1. Read the relevant term file(s) and select 1–3 concepts that match the concrete problem.
2. Use each concept's **Ask** and **Moves** to change the relevant code directly; do not stop at explaining the glossary unless the user explicitly asks for diagnosis or a plan only.
3. Verify with the concept's **Verify** guidance and the repository's normal tests/evidence.
4. Reply in plain Chinese (大白话): name each concept, explain it in one plain sentence, describe the concrete change you made, and report what you verified. Do not dump jargon without translating it.

## Route to the right section

### UX and interface

| If the problem is about… | Read |
|---|---|
| Perceived speed, attention, cognitive effort, mental models, affordances | `terms/ux/perception-and-cognition.md` |
| Motion feel, physical interaction, animation timing, touch/drag behavior | `terms/ux/interaction-and-motion.md` |
| Human timing mistakes, forgiving inputs, undo, validation, destructive actions | `terms/ux/input-forgiveness-and-errors.md` |
| Labels, navigation, findability, disclosure, hierarchy | `terms/ux/navigation-and-information-architecture.md` |
| Loading, server round-trips, optimistic updates, stale data, rollback | `terms/ux/async-states-and-feedback.md` |
| Content jumping, CLS, reserved space, font/hydration shifts | `terms/ux/layout-stability.md` |
| Visual hierarchy, tokens, alignment, density, grouping, safe areas | `terms/ux/visual-consistency-and-density.md` |
| Microcopy, action labels, content ordering, localization | `terms/ux/copy-and-content-clarity.md` |
| Keyboard, screen readers, controller navigation, legibility, remapping, captions | `terms/ux/accessibility-and-inclusion.md` |

### Resilience, systems, and multiplayer

| If the problem is about… | Read |
|---|---|
| Partial failure, retries, degradation, flow control, overload | `terms/resilience/failure-design-and-flow-control.md` |
| Progress guarantees, deadlock, livelock, race conditions, concurrency correctness | `terms/systems/concurrency-and-progress.md` |
| Replicas, consistency, consensus, distributed correctness | `terms/systems/consistency-and-distribution.md` |
| Tail latency, queues, bottlenecks, saturation, resource behavior | `terms/systems/performance-and-resource-flow.md` |
| Multiplayer prediction, rollback, tick rate, determinism, large-world simulation | `terms/systems/realtime-simulation-and-netcode.md` |

### Logic, verification, and product

| If the problem is about… | Read |
|---|---|
| Empty evidence, misleading metrics, false positives, measurement traps | `terms/logic-and-measurement/truth-evidence-and-metrics.md` |
| Invariants, fuzzing, property tests, regression gates, playtesting, look development | `terms/logic-and-measurement/verification-and-quality.md` |
| Jobs to be done, activation, defaults, capability growth, friction, product quality | `terms/product-and-evolution/product-judgment-and-adoption.md` |
| Compatibility, contracts, rollout, deprecation, kill switches, software evolution | `terms/product-and-evolution/contracts-and-change.md` |

### Game craft and audio

| If the problem is about… | Read |
|---|---|
| Character control, jumping, cameras, aim, input response, movement weight | `terms/game-craft/character-feel-and-controls.md` |
| Impact, animation feedback, haptics, telegraphing, tactile game feel | `terms/game-craft/animation-and-tactile-feedback.md` |
| Core loops, motivation, difficulty, agency, mastery, replayability | `terms/game-craft/loops-motivation-and-pacing.md` |
| World guidance, landmarks, onboarding, diegetic UI, ambient life, photo mode | `terms/game-craft/world-guidance-and-onboarding.md` |
| Spatial sound, occlusion, reverb, adaptive music, voice management | `terms/game-craft/audio-and-soundscape.md` |

### Real-time graphics and engine performance

| If the problem is about… | Read |
|---|---|
| Frame pacing, hitches, streaming, engine throughput, thermal behavior | `terms/graphics/frame-pacing-and-engine-performance.md` |
| Draw calls, batching, culling, LOD, shader pipelines, GPU occupancy | `terms/graphics/gpu-pipeline-and-culling.md` |
| PBR, HDR, global illumination, ray tracing, probes, light transport | `terms/graphics/lighting-and-global-illumination.md` |
| Shadow maps, soft shadows, occlusion, reflections, probe fallback | `terms/graphics/shadows-occlusion-and-reflections.md` |
| BRDFs, microfacets, coats, transmission, texture mapping, weathering | `terms/graphics/materials-and-surfaces.md` |
| Sky, fog, clouds, rain, oceans, underwater scattering, refraction | `terms/graphics/atmosphere-weather-and-water.md` |
| Tone mapping, exposure, grading, camera optics, lens and sensor artifacts | `terms/graphics/camera-color-and-post-processing.md` |
| Anti-aliasing, temporal stability, upscaling, ghosting, denoising, flicker | `terms/graphics/anti-aliasing-and-image-stability.md` |
| Meshlets, transparency, hair, cloth, skinning, silhouette detail | `terms/graphics/geometry-transparency-and-deformation.md` |
| Foliage, wind, scattering, biomes, terrain blending, erosion | `terms/graphics/nature-foliage-and-terrain.md` |

The master index is `terms/README.md`.

## How to answer with this skill

For each selected concept, use this compact shape:

- **Name** — plain-language definition.
- **Why it matters here** — connect it to the user's concrete surface or invariant.
- **Diagnostic** — the question that reveals whether the concept is present or violated.
- **Move** — the design or engineering action to take.
- **Verify** — the observable test, measurement, capture, or user-facing evidence.

If the user asks for a review, report findings in terms of user impact or system invariant first, then name the concept. If the user asks for implementation, use the concept to shape the implementation, but follow the target project's own conventions and specialist skills.

## Source posture

The initial seed was inspired by a public X post collecting twelve terms, and later expansions extended the vocabulary across product craft, game development, real-time simulation, audio, and rendering. This glossary uses original explanations rather than republishing source text. See `references/seed-12-words.md` and `references/sources-and-influences.md`.

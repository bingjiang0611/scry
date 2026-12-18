# Glossary index

Read the smallest relevant file first. Entries are intentionally concise and practical. The glossary currently contains **435 terms across 33 section files**.

## UX and interface

| File | Focus | Example terms |
|---|---|---|
| [`ux/perception-and-cognition.md`](ux/perception-and-cognition.md) | How users perceive speed, meaning, effort, and control | perceived latency, cognitive load, affordance, mental model |
| [`ux/interaction-and-motion.md`](ux/interaction-and-motion.md) | Physical interaction and motion quality | hitstop, interruptibility, velocity handoff, rubber-banding |
| [`ux/input-forgiveness-and-errors.md`](ux/input-forgiveness-and-errors.md) | Human timing mistakes, validation, recovery, destructive actions | coyote time, input buffering, undo, validation timing |
| [`ux/navigation-and-information-architecture.md`](ux/navigation-and-information-architecture.md) | Findability, labels, hierarchy, disclosure | information scent, progressive disclosure, wayfinding |
| [`ux/async-states-and-feedback.md`](ux/async-states-and-feedback.md) | Loading, optimistic updates, rollback, stale data | optimistic UI, skeleton screen, rollback, loading masking |
| [`ux/layout-stability.md`](ux/layout-stability.md) | Layout shift, reserved space, font and hydration movement | CLS, scroll anchoring, hydration shift, late-injected UI |
| [`ux/visual-consistency-and-density.md`](ux/visual-consistency-and-density.md) | Visual hierarchy, identity, tokens, alignment, typography, density | stable identity, design tokens, Gestalt principles, safe area / overscan |
| [`ux/copy-and-content-clarity.md`](ux/copy-and-content-clarity.md) | Interface language, action labels, scanability, localization | microcopy, verb-first labels, front-loading, localization |
| [`ux/accessibility-and-inclusion.md`](ux/accessibility-and-inclusion.md) | Inclusive interaction, controller navigation, legibility, captions | keyboard operability, reduced motion, input remapping, subtitles and captions |

## Resilience, systems, and multiplayer

| File | Focus | Example terms |
|---|---|---|
| [`resilience/failure-design-and-flow-control.md`](resilience/failure-design-and-flow-control.md) | Partial failure, retries, overload, isolation | graceful degradation, circuit breaker, backpressure |
| [`systems/concurrency-and-progress.md`](systems/concurrency-and-progress.md) | Progress and correctness under concurrency | liveness, safety, deadlock freedom, livelock |
| [`systems/consistency-and-distribution.md`](systems/consistency-and-distribution.md) | Distributed agreement and replica behavior | linearizability, eventual consistency, quorum, split brain |
| [`systems/performance-and-resource-flow.md`](systems/performance-and-resource-flow.md) | Queues, saturation, tail behavior, resource bottlenecks | tail latency, Little's law, cache stampede |
| [`systems/realtime-simulation-and-netcode.md`](systems/realtime-simulation-and-netcode.md) | Multiplayer prediction, rollback, synchronization, determinism | client-side prediction, rollback netcode, tick rate, fixed timestep |

## Logic, verification, and product

| File | Focus | Example terms |
|---|---|---|
| [`logic-and-measurement/truth-evidence-and-metrics.md`](logic-and-measurement/truth-evidence-and-metrics.md) | Evidence quality and metric traps | vacuously true, denominator blindness, Goodhart's law |
| [`logic-and-measurement/verification-and-quality.md`](logic-and-measurement/verification-and-quality.md) | Correctness evidence, regression practice, playtesting, visual quality | invariants, fuzzing, property-based testing, visual regression testing |
| [`product-and-evolution/product-judgment-and-adoption.md`](product-and-evolution/product-judgment-and-adoption.md) | Activation, product quality, capability growth, user value | job to be done, time to value, pit of success, friction log |
| [`product-and-evolution/contracts-and-change.md`](product-and-evolution/contracts-and-change.md) | Compatibility, rollout, API and product evolution | Hyrum's law, backward compatibility, canary release, kill switch |

## Game craft and audio

| File | Focus | Example terms |
|---|---|---|
| [`game-craft/character-feel-and-controls.md`](game-craft/character-feel-and-controls.md) | Character control, cameras, movement forgiveness, input response | jump buffering, apex hang, corner correction, aim assist |
| [`game-craft/animation-and-tactile-feedback.md`](game-craft/animation-and-tactile-feedback.md) | Impact, animation feedback, haptics, telegraphing | screen shake / trauma, squash and stretch, motion matching, adaptive triggers |
| [`game-craft/loops-motivation-and-pacing.md`](game-craft/loops-motivation-and-pacing.md) | Loops, motivation, difficulty, agency, mastery | core loop, flow, variable reward, player expression |
| [`game-craft/world-guidance-and-onboarding.md`](game-craft/world-guidance-and-onboarding.md) | World readability, landmarks, onboarding, ambient life | weenies, golden path, teach by doing, diegetic UI |
| [`game-craft/audio-and-soundscape.md`](game-craft/audio-and-soundscape.md) | Spatial sound, reverb, variation, adaptive music | spatial audio / HRTF, occlusion / obstruction, audio LOD |

## Real-time graphics and engine performance

| File | Focus | Example terms |
|---|---|---|
| [`graphics/frame-pacing-and-engine-performance.md`](graphics/frame-pacing-and-engine-performance.md) | Frame delivery, hitches, streaming, threading, memory, thermal behavior | frame pacing, percentile frame times, asset streaming, job system |
| [`graphics/gpu-pipeline-and-culling.md`](graphics/gpu-pipeline-and-culling.md) | Draw submission, batching, culling, LOD, shader pipelines, GPU utilization | draw calls, GPU-driven rendering, HZB, shader permutations, overdraw |
| [`graphics/lighting-and-global-illumination.md`](graphics/lighting-and-global-illumination.md) | Physical light, color space, GI, ray tracing, probes, light transport | PBR, HDR rendering, DDGI, ReSTIR, light clustering |
| [`graphics/shadows-occlusion-and-reflections.md`](graphics/shadows-occlusion-and-reflections.md) | Shadowing, contact grounding, ambient occlusion, reflection fallback | cascaded shadow maps, PCSS, bent normals, hybrid reflections |
| [`graphics/materials-and-surfaces.md`](graphics/materials-and-surfaces.md) | Material response, texture projection, surface wear, layering | BRDF, GGX, subsurface scattering, triplanar mapping, texel density |
| [`graphics/atmosphere-weather-and-water.md`](graphics/atmosphere-weather-and-water.md) | Sky, fog, clouds, precipitation, oceans, underwater media | atmospheric scattering, volumetric clouds, FFT ocean, refraction |
| [`graphics/camera-color-and-post-processing.md`](graphics/camera-color-and-post-processing.md) | Tone mapping, exposure, grading, optics, lens and sensor artifacts | ACES / AgX, eye adaptation, bokeh, bloom, halation |
| [`graphics/anti-aliasing-and-image-stability.md`](graphics/anti-aliasing-and-image-stability.md) | Temporal stability, reconstruction, upscaling, denoising, flicker | TAA, ghosting, disocclusion, blue noise, specular aliasing |
| [`graphics/geometry-transparency-and-deformation.md`](graphics/geometry-transparency-and-deformation.md) | Virtualized geometry, transparency, hair, cloth, deformation, edge detail | meshlets, order-independent transparency, skinning, silhouette detail |
| [`graphics/nature-foliage-and-terrain.md`](graphics/nature-foliage-and-terrain.md) | Vegetation, wind, biomes, terrain integration, erosion | foliage translucency, procedural scattering, tree growth models |

## Entry shape

Every entry uses the same practical skeleton:

- **Meaning** — what the term means in plain language.
- **Use** — when the term is the right lens.
- **Ask** — the diagnostic question.
- **Moves** — design or engineering actions.
- **Verify** — how to observe or test it.
- **Adjacent** — nearby concepts it can be confused with.

See [`../references/term-template.md`](../references/term-template.md).

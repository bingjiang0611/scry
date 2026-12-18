# Sources and influences

This glossary is a synthesis, not a copy of one source. Entries are written in original language and organized for practical software work.

## Seed source

- Vineer Pasam, public X post illustrating Lauren/@poteto’s “12 words that change how you build software”: <https://x.com/vineerpasam/status/2128435023389081741>

The post seeded the initial twelve-term set. The repository does not reproduce the source cards' full text or artwork.

## Broader conceptual influences

The expanded vocabulary draws on well-known ideas from:

- human-computer interaction and usability — affordances, signifiers, recognition over recall, cognitive load, visibility of system status, information scent, progressive disclosure, Fitts's law, Hick's law, and consistency;
- interface motion and visual design — direct manipulation, interruptibility, velocity continuity, rubber-banding, hierarchy, stable identity, design tokens, optical alignment, Gestalt grouping, and information density;
- content design and accessibility — microcopy, verb-first labels, front-loading, localization, keyboard operability, controller navigation, reduced motion, remapping, captions, legibility, and safe areas;
- resilience engineering and software evolution — graceful degradation, timeouts, circuit breakers, backoff, backpressure, load shedding, idempotency, compatibility, contracts, staged rollout, deprecation, and kill switches;
- concurrent and distributed systems — liveness, safety, deadlock freedom, livelock, atomicity, consensus, quorum, linearizability, replication, and split-brain behavior;
- performance analysis — tail latency, saturation, queueing, Little's law, bottlenecks, cold starts, debounce, throttle, caching, and resource flow;
- game feel, locomotion, and animation — jump forgiveness, acceleration and friction curves, camera behavior, hitstop, animation cancelling, squash and stretch, root motion, motion matching, inverse kinematics, haptics, telegraphing, and weight;
- game design, world guidance, and audio — core loops, flow, emergence, mastery, meaningful choice, environmental storytelling, landmarks, onboarding, diegetic interfaces, spatial audio, occlusion, reverb, ambience, variation, and adaptive music;
- real-time simulation and multiplayer networking — client-side prediction, reconciliation, interpolation, lag compensation, rollback, authoritative servers, tick rate, clock synchronization, determinism, fixed timesteps, and large-world coordinates;
- real-time rendering and engine performance — frame pacing, streaming, batching, culling, physically based rendering, global illumination, ray tracing, shadows, reflections, materials, atmosphere, post-processing, anti-aliasing, virtualized geometry, vegetation, profiling, and GPU budgets;
- verification, testing, and look development — invariants, fuzzing, property-based testing, golden tests, visual regression, regression gates, crash reporting, telemetry, playtesting, A/B captures, blind review, reference matching, and controlled look-development scenes;
- product judgment — jobs to be done, time to value, pits of success, sensible defaults, escape hatches, paper cuts, friction logs, Kano, peak-end effects, and dogfooding.

## Term-selection standard

A term belongs here when naming it helps a builder notice a real property or tradeoff. It should lead to better questions, design moves, implementation choices, or verification — not merely sound sophisticated.

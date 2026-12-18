# Graphics — Frame pacing and engine performance

Concepts for keeping frame delivery consistent and diagnosing where engine or rendering work exceeds the available time. `Frame budget` and `Jank` are canonical in `terms/ux/interaction-and-motion.md`, and `Tail latency` is canonical in `terms/systems/performance-and-resource-flow.md`.

### Frame pacing

**Meaning.** Frame pacing is the regularity with which completed frames reach the display, distinct from average frame rate.

**Use.** Input responsiveness, camera motion, animation smoothness, variable refresh rate, frame limiters, and platform certification.

**Ask.** Are frames arriving at even intervals, or do alternating fast and slow frames make a high average FPS feel uneven?

**Moves.** Measure frame-present intervals, align simulation and render submission, avoid bursty frame limiters, smooth input sampling, and test with vsync, VRR, and uncapped modes.

**Verify.** Inspect frame-time histograms and present-to-present timelines rather than FPS averages; compare p50, p95, and worst spacing under load.

**Adjacent.** Percentile frame times (p99 / 1% lows), hitches / stutter, frame budget, jank.

### Percentile frame times (p99 / 1% lows)

**Meaning.** Percentile frame times (p99 / 1 % lows) describe how bad the slow frames are, with p99 or 1% lows exposing pain hidden by averages.

**Use.** Performance acceptance, regression gates, optimization comparison, platform tuning, and competitive input consistency.

**Ask.** How often do frames exceed the budget, how far beyond it do they go, and are those spikes clustered around specific events?

**Moves.** Capture long representative sessions, align percentiles with gameplay markers, separate loading from traversal/combat, and optimize the frames that actually cross the budget.

**Verify.** Report p50/p95/p99 and 1% lows on target hardware with fixed scenes and seeds; compare distributions before merging a rendering change.

**Adjacent.** Tail latency, frame pacing, thermal throttling, regression gates.

### Hitches / stutter

**Meaning.** Hitches are isolated long frames or clusters of long frames that interrupt motion even when average frame rate is acceptable.

**Use.** Streaming, shader compilation, asset loading, garbage collection, network replication, physics spikes, and editor/runtime diagnostics.

**Ask.** Does the hitch correlate with entering a new area, first-use effects, memory allocation, IO, or a synchronous engine task?

**Moves.** Correlate frame spikes with profiler events, prewarm shaders and assets, stream asynchronously, amortize work, and remove synchronous IO from the render path.

**Verify.** Capture traces around repeated reproductions and confirm that the worst-frame and spike-count metrics fall, not only average frame time.

**Adjacent.** Asset and world streaming, shader precompilation / pipeline cache, time slicing / amortization, frame pacing.

### CPU-bound vs GPU-bound

**Meaning.** A frame is CPU-bound when CPU work limits frame rate and GPU-bound when GPU execution or presentation is the limiting stage.

**Use.** Optimization triage, scaling decisions, engine architecture, platform comparison, and capture interpretation.

**Ask.** Is the GPU idle waiting for draw submission, or is the CPU idle waiting for GPU completion?

**Moves.** Measure CPU and GPU frame timelines together, test resolution or effects scaling to isolate the bottleneck, and avoid optimizing the nonlimiting side first.

**Verify.** Use RenderDoc, PIX, Nsight, or platform timers to compare CPU frame time, GPU busy time, queue bubbles, and utilization at fixed content.

**Adjacent.** Profiling / GPU timers, bottleneck, job system / multithreading, bandwidth-bound / fill-rate-bound.

### Bandwidth-bound / fill-rate-bound

**Meaning.** Rendering is limited by memory traffic or pixel-writing rate rather than arithmetic, draw submission, or scene complexity alone.

**Use.** Fullscreen effects, particles, transparency, deferred lighting, high-resolution output, and mobile or integrated GPUs.

**Ask.** Does cost scale primarily with pixels touched, render-target traffic, texture reads, or alpha-blended layers rather than vertex or shader ALU count?

**Moves.** Reduce overdraw, lower render-target precision or count, compress textures, batch fullscreen passes, use mip levels, and simplify transparent layers.

**Verify.** Compare performance across resolutions and capture bandwidth counters, pixel throughput, render-target formats, and overdraw heatmaps.

**Adjacent.** Overdraw, variable rate shading (VRS), CPU-bound vs GPU-bound, dynamic resolution / upscaling.

### Asset and world streaming

**Meaning.** Assets and world cells are loaded, instantiated, and released incrementally around the player's current and predicted location.

**Use.** Open worlds, large levels, texture streaming, seamless traversal, memory-constrained platforms, and loading masking.

**Ask.** Can streaming keep up with worst-case movement speed without visible pop-in, hitches, or memory spikes?

**Moves.** Budget IO and CPU time per frame, prioritize by screen contribution and lookahead, prefetch along likely paths, compress data, and define graceful degradation for fast travel.

**Verify.** Test low-end disk/memory paths, fast traversal, backward movement, teleporting, and repeated boundary crossings while measuring hitches and residency.

**Adjacent.** Loading masking (corridors, elevators, fades), hitches / stutter, virtual texturing, memory pools / allocation-free frames.

### Asset compression (texture, mesh)

**Meaning.** Textures and meshes are stored in compressed formats to reduce disk, memory, and bandwidth cost, often with quality or decode tradeoffs.

**Use.** Texture streaming, open worlds, mobile packaging, GPU memory pressure, mesh density, and patch size control.

**Ask.** Which compression artifacts are visible at gameplay distance, and does the chosen format reduce the resource that is actually constrained?

**Moves.** Use block-compressed GPU texture formats, tune mip content, quantize mesh attributes carefully, choose mesh compression by decode cost, and preserve normal-map quality.

**Verify.** Inspect memory residency, decode time, visual A/B captures, mip transitions, normal artifacts, package size, and frame-time impact on target hardware.

**Adjacent.** Asset and world streaming, virtual texturing, mip mapping, bandwidth-bound / fill-rate-bound.

### Time slicing / amortization

**Meaning.** Expensive work is spread across several frames instead of being performed synchronously in one frame.

**Use.** Pathfinding, visibility updates, procedural generation, AI decisions, asset processing, light/probe updates, and cleanup tasks.

**Ask.** Which expensive operation creates a periodic spike, and can correctness tolerate progressive or slightly stale completion?

**Moves.** Budget work per frame, queue tasks by priority, version partial results, avoid visible half-updated state, and flush work before states that require exactness.

**Verify.** Measure worst frame time and task latency under load; inspect priority starvation and correctness when input or world state changes mid-update.

**Adjacent.** Hitches / stutter, starvation freedom, liveness, memory pools / allocation-free frames.

### Job system / multithreading

**Meaning.** Engine work is decomposed into jobs that run across cores while respecting dependencies, affinity, and synchronization cost.

**Use.** Animation, physics, culling, particles, streaming, rendering command generation, and CPU-bound scenes.

**Ask.** Is the workload parallel enough to scale, or do dependencies, locks, and small tasks make multithreading add overhead?

**Moves.** Model dependencies explicitly, batch small work, minimize shared mutable state, isolate critical sections, and profile worker utilization rather than assuming core scaling.

**Verify.** Capture CPU timelines on high- and low-core-count hardware; inspect idle gaps, contention, priority inversion, and determinism requirements.

**Adjacent.** Data-oriented design / cache locality, CPU-bound vs GPU-bound, priority inversion, race condition.

### Data-oriented design / cache locality

**Meaning.** Data layout and access patterns are organized around how the CPU cache and memory system behave rather than around object ownership alone.

**Use.** Entity updates, particles, animation, physics, rendering visibility, and hot loops over many components.

**Ask.** Does the hot path stream compact relevant data, or does it chase pointers and touch unrelated fields cache line by cache line?

**Moves.** Store hot fields contiguously, split cold data, batch homogeneous work, reduce branchy pointer chasing, and measure before changing architecture.

**Verify.** Compare cache-miss counters, memory bandwidth, instructions per entity, and frame time on realistic entity counts rather than microbenchmarks alone.

**Adjacent.** Job system / multithreading, memory pools / allocation-free frames, bottleneck, throughput.

### Memory pools / allocation-free frames

**Meaning.** Runtime memory is reused from stable pools so normal frames avoid allocator traffic, fragmentation, and unpredictable allocation cost.

**Use.** Entities, particles, render packets, network replication, temporary CPU/GPU data, and long-running sessions.

**Ask.** Does steady-state gameplay allocate every frame, and can allocation spikes explain hitches or fragmentation after long play?

**Moves.** Pool frame temporaries and common object sizes, bound lifetimes, use per-thread arenas carefully, reset rather than destroy where safe, and instrument allocator behavior.

**Verify.** Measure allocations per frame, pool high-water marks, fragmentation, worst-frame spikes, and correctness across reuse and object destruction ordering.

**Adjacent.** Time slicing / amortization, hitches / stutter, asset and world streaming, liveness.

### Dynamic resolution / upscaling

**Meaning.** Internal render resolution is reduced or reconstructed through temporal/spatial upscaling to maintain frame-time targets.

**Use.** GPU-bound scenes, consoles, handhelds, high-refresh modes, heavy ray tracing, and variable scene complexity.

**Ask.** Does resolution scaling respond quickly enough to GPU load without visible pumping, blur, or disocclusion artifacts?

**Moves.** Measure GPU frame time feedback, clamp scale ranges, use high-quality temporal reconstruction, separate UI resolution, and tune sharpness per platform.

**Verify.** Capture p95/p99 frame times during load spikes and inspect vegetation, particles, text, motion, thin geometry, and aliasing at minimum scale.

**Adjacent.** TAAU / temporal upscaling, bandwidth-bound / fill-rate-bound, frame pacing, variable rate shading (VRS).

### Profiling / GPU timers

**Meaning.** GPU work is measured with timestamped pipeline events because wall-clock CPU timing cannot show overlapping queue execution accurately.

**Use.** Pass-level optimization, regression analysis, bottleneck isolation, frame budget review, and renderer feature comparison.

**Ask.** Which render pass, queue, or shader actually consumes GPU time, and is measurement distorted by serialization or synchronization?

**Moves.** Insert scoped GPU timers, capture with RenderDoc/PIX/Nsight, compare overlapping async work carefully, label passes, and profile realistic scenes on target GPUs.

**Verify.** Repeat captures for variance, compare total GPU time with frame pacing, and confirm optimization claims with both pass-level timings and end-to-end frame percentiles.

**Adjacent.** CPU-bound vs GPU-bound, async compute, regression gates, bottleneck.

### Thermal throttling

**Meaning.** Sustained heat causes hardware to reduce clocks, making performance degrade over time even when scene complexity stays constant.

**Use.** Mobile, handheld, laptop, console-quality modes, long sessions, benchmarks, and performance regression investigation.

**Ask.** Does frame rate decline after minutes of sustained load while temperature rises and clocks fall?

**Moves.** Test sustained rather than only cold runs, budget power as well as time, reduce redundant work, expose performance modes, and avoid benchmarking one device as universal.

**Verify.** Log temperature, clocks, power, and frame percentiles over long sessions; compare cold-start and thermally steady results on target hardware.

**Adjacent.** Percentile frame times (p99 / 1% lows), dynamic resolution / upscaling, frame budget, tail latency.

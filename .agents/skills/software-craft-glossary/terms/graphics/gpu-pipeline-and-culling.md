# Graphics — GPU pipeline and culling

Concepts for reducing submitted work, exploiting GPU parallelism, and avoiding invisible or unnecessary pixel cost.

### Draw calls

**Meaning.** A draw call submits one batch of geometry with a particular pipeline state; too many small calls can make the CPU the bottleneck.

**Use.** Scene rendering, UI meshes, particles, instancing decisions, mobile rendering, and CPU-bound frame diagnosis.

**Ask.** Is CPU time dominated by validating and submitting many small draws rather than by useful scene work?

**Moves.** Merge compatible geometry, instance repeated objects, reduce material/state fragmentation, use indirect or GPU-driven submission where appropriate, and measure rather than blindly batching.

**Verify.** Count draws and CPU submission time in RenderDoc or PIX; compare frame time before and after batching on the slowest target CPU.

**Adjacent.** State changes, instancing / batching, indirect draws, CPU-bound vs GPU-bound.

### State changes

**Meaning.** Pipeline, shader, texture, render-target, and blend-state changes carry CPU and sometimes GPU cost beyond the draw itself.

**Use.** Material sorting, render-pass architecture, transparency, shadow rendering, UI, and batching design.

**Ask.** Are draws ordered so expensive states change rarely, or do nearby objects constantly reopen the same pipeline configuration?

**Moves.** Sort by pass and pipeline state, reduce material permutations, use texture arrays or bindless resources where appropriate, and profile the cost that actually dominates.

**Verify.** Inspect event timelines, pipeline-state change counts, and CPU overhead in captures; validate visual correctness after sorting.

**Adjacent.** Draw calls, shader permutations, instancing / batching, GPU-driven rendering.

### Instancing / batching

**Meaning.** Many copies of compatible geometry are drawn together, either through hardware instancing or by combining them into larger batches.

**Use.** Foliage, rocks, crowds, projectiles, repeated props, particles, UI glyphs, and modular environments.

**Ask.** Which repeated objects share mesh and material closely enough to batch without losing needed variation?

**Moves.** Use instance buffers for transforms and variation, batch static geometry where memory allows, avoid excessive unique state, and handle culling or LOD per instance when needed.

**Verify.** Compare draw count, memory use, CPU submission time, GPU vertex cost, and visual variation in dense stress scenes.

**Adjacent.** Draw calls, GPU-driven rendering, indirect draws, procedural scattering.

### GPU-driven rendering

**Meaning.** The GPU selects, culls, compacts, or generates rendering work with minimal CPU involvement for each object.

**Use.** Dense open worlds, virtualized geometry, massive instancing, particles, dynamic destruction, and CPU-limited renderers.

**Ask.** Is the CPU spending more time deciding what to draw than the decision is worth for this scene scale?

**Moves.** Store scene data in GPU buffers, use compute culling and compaction, emit indirect commands, preserve debug visualization, and define CPU fallback paths.

**Verify.** Capture CPU/GPU timelines under high object counts; inspect correctness of culling, sorting, LOD, memory bounds, and debuggability.

**Adjacent.** Indirect draws, mesh shaders, virtualized geometry / meshlets, job system / multithreading.

### Indirect draws

**Meaning.** Draw parameters come from GPU-visible buffers rather than being individually encoded by the CPU.

**Use.** GPU culling, compaction, instancing, meshlet rendering, procedural geometry, and variable object counts.

**Ask.** Can object count and draw arguments change on the GPU without a CPU readback or synchronization stall?

**Moves.** Write indirect argument buffers from compute, use counted indirect execution where supported, validate buffer bounds, and avoid CPU readbacks in the hot path.

**Verify.** Inspect captures for indirect command correctness, queue bubbles, synchronization, draw-count mismatches, and behavior when compaction outputs zero work.

**Adjacent.** GPU-driven rendering, draw calls, culling (frustum, occlusion, distance, small-object), virtualized geometry / meshlets.

### LOD (level of detail)

**Meaning.** Objects use progressively simpler meshes, materials, animation, or simulation as their screen contribution decreases.

**Use.** Large environments, characters, foliage, vehicles, effects, memory control, and GPU/CPU scaling.

**Ask.** Is detail reduction timely enough to save cost but subtle enough that players do not notice popping or behavior changes?

**Moves.** Choose LOD by screen size or distance, design transitions, share materials where possible, tune hysteresis, and validate silhouette, normals, shadows, and collision expectations separately.

**Verify.** Capture LOD transition distances, triangle counts, frame time, memory, popping, and shimmering during camera motion and streaming.

**Adjacent.** HLOD, impostors, hysteresis, silhouette detail.

### HLOD

**Meaning.** Hierarchical level of detail combines groups of distant objects into simplified proxy geometry or clusters.

**Use.** Cities, forests, large buildings, distant terrain features, streaming worlds, and draw-call reduction.

**Ask.** Can distant clusters be represented as one coherent object without obvious lighting, silhouette, or intersection artifacts?

**Moves.** Build cluster hierarchies, bake or generate proxy geometry and materials, preserve impostor/shadow behavior, and coordinate HLOD with streaming cells.

**Verify.** Inspect distant skylines, transition boundaries, draw-call counts, memory use, lighting mismatch, and popping during approach and rotation.

**Adjacent.** LOD (level of detail), impostors, asset and world streaming, instancing / batching.

### Impostors

**Meaning.** Distant complex objects are represented by camera-facing cards, baked views, or simplified volumetric approximations.

**Use.** Trees, crowds, buildings, distant vehicles, smoke columns, and expensive objects near the far plane.

**Ask.** Does the impostor preserve silhouette, parallax, lighting, and motion well enough at its intended distance?

**Moves.** Bake multiple views or octahedral representations, blend transitions, match color and shadowing, and choose when true geometry is cheaper or more convincing.

**Verify.** Inspect orbiting camera motion, close-up transitions, lighting changes, temporal stability, memory, and overdraw.

**Adjacent.** HLOD, LOD (level of detail), foliage translucency, temporal stability / flicker.

### Culling (frustum, occlusion, distance, small-object)

**Meaning.** Rendering work is skipped for objects outside the camera, hidden by other geometry, too far away, or too small to matter.

**Use.** Dense scenes, open worlds, indoor environments, shadow passes, particles, and CPU/GPU cost reduction.

**Ask.** How much submitted work is invisible, and which culling method is accurate enough for its cost?

**Moves.** Use hierarchical bounds, frustum tests, occlusion queries or reprojection, distance cutoffs, screen-size thresholds, and conservative rules that avoid visible popping.

**Verify.** Visualize culled/visible sets, count triangles and draws, test camera rotation and thin objects, and measure both culling cost and saved GPU work.

**Adjacent.** Hierarchical Z-buffer (HZB), LOD (level of detail), GPU-driven rendering, frame budget.

### Hierarchical Z-buffer (HZB)

**Meaning.** A mip hierarchy of depth values supports efficient occlusion tests against the closest or farthest depth in screen regions.

**Use.** GPU occlusion culling, software raster culling, volumetrics, SSR, and visibility acceleration.

**Ask.** Is last frame or current-pass depth reliable enough to cull without popping dynamic objects?

**Moves.** Build HZB conservatively, test object bounds against appropriate mip levels, account for motion and disocclusion, and combine with frustum and distance culling.

**Verify.** Inspect false culling artifacts during camera cuts, fast motion, alpha-tested surfaces, resolution scaling, and reprojection failure.

**Adjacent.** Culling (frustum, occlusion, distance, small-object), disocclusion, motion vectors, GPU-driven rendering.

### Shader precompilation / pipeline cache

**Meaning.** Shaders and pipeline state objects are compiled or cached before first use so gameplay does not hitch at the moment an effect appears.

**Use.** Shader-heavy engines, first-time effects, streaming, console/PC releases, and platform-specific pipeline creation.

**Ask.** Which shader or pipeline variant is first used during gameplay, and does that first use create a frame spike?

**Moves.** Prewarm known permutations, cache pipeline objects, load caches asynchronously, instrument compilation events, and provide fallback behavior for missing or stale caches.

**Verify.** Test clean installs and cache-cold runs, measure hitch counts during first-use effects, and inspect driver/platform variation.

**Adjacent.** Shader permutations, hitches / stutter, asset compression (texture, mesh), regression gates.

### Shader permutations

**Meaning.** Shader variants multiply with material features, lighting modes, platforms, quality settings, and vertex formats.

**Use.** Material systems, shader compilation time, pipeline cache size, runtime hitching, memory use, and build automation.

**Ask.** Which permutations are actually reachable in shipping content, and which combinations explode compile or cache cost?

**Moves.** Trim unused features, share uber-shader variants deliberately, use dynamic branching only when cheaper, track permutation usage, and precompile critical combinations.

**Verify.** Measure compile time, cache size, memory, first-use hitches, and coverage across all quality presets and platform feature levels.

**Adjacent.** Shader precompilation / pipeline cache, state changes, register pressure / occupancy, feature flag.

### Register pressure / occupancy

**Meaning.** High per-thread register use can limit how many shader threads reside on a GPU simultaneously, reducing latency hiding and occupancy.

**Use.** Complex lighting shaders, ray tracing, compute passes, mobile GPUs, and optimization of counterintuitively slow short shaders.

**Ask.** Is the shader slow because of arithmetic and memory traffic, or because register usage leaves too few active threads?

**Moves.** Inspect compiler statistics, reduce live state, split passes where appropriate, balance unrolling, use smaller data types carefully, and compare occupancy with actual throughput.

**Verify.** Capture shader occupancy, register counts, spill traffic, wave utilization, and pass time before and after changes on target GPUs.

**Adjacent.** Profiling / GPU timers, async compute, shader permutations, bandwidth-bound / fill-rate-bound.

### Async compute

**Meaning.** Independent compute work runs concurrently with graphics work on a separate GPU queue to use otherwise idle execution resources.

**Use.** Post-processing, particles, physics, culling, ray tracing acceleration structures, denoising, and GPU-driven rendering.

**Ask.** Does the workload overlap cleanly with graphics work, or do dependencies force synchronization that removes the benefit?

**Moves.** Identify independent work, use fences sparingly, avoid resource hazards, balance queue occupancy, and measure end-to-end frame time rather than queue utilization alone.

**Verify.** Capture queue timelines in PIX or Nsight; inspect bubbles, hazards, synchronization cost, and variance across GPU vendors.

**Adjacent.** Profiling / GPU timers, register pressure / occupancy, GPU-driven rendering, CPU-bound vs GPU-bound.

### Variable rate shading (VRS)

**Meaning.** Different screen regions or primitives use different pixel shading rates, spending detail where it matters and reducing cost elsewhere.

**Use.** Motion edges, peripheral vision, foveated rendering, VR, low-importance materials, and GPU-bound high-resolution output.

**Ask.** Where can shading detail be reduced without visible blur, edge crawl, or loss of important texture detail?

**Moves.** Drive rates by motion, depth, luminance, gaze, or material importance; validate interaction with TAA/upscaling; and expose quality presets conservatively.

**Verify.** Compare frame time and visual artifacts in motion, text-like detail, specular highlights, transparency, and edge cases across supported hardware.

**Adjacent.** Dynamic resolution / upscaling, bandwidth-bound / fill-rate-bound, temporal stability / flicker, image stability.

### Overdraw

**Meaning.** The same screen pixel is shaded multiple times, often because of transparency, particles, foliage, overlapping geometry, or fullscreen effects.

**Use.** Fill-rate optimization, mobile rendering, volumetrics, particles, alpha-tested vegetation, UI, and scene complexity analysis.

**Ask.** How many layers touch the expensive pixels, and which layer contributes little visible result?

**Moves.** Visualize overdraw, tighten particle geometry, sort or reduce transparency, use alpha testing selectively, clip hidden geometry, and simplify overlapping lights or effects.

**Verify.** Measure overdraw heatmaps, pixel shader cost, bandwidth counters, and frame time at worst-case camera positions.

**Adjacent.** Bandwidth-bound / fill-rate-bound, alpha testing vs alpha blending, order-independent transparency, variable rate shading (VRS).

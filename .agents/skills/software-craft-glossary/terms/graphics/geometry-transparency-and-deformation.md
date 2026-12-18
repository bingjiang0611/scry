# Graphics — Geometry, transparency, and deformation

Concepts for representing dense geometry, layered transparency, and moving surfaces without losing silhouettes, sorting correctness, or frame-time control.

### Virtualized geometry / meshlets

**Meaning.** Dense meshes are divided into small meshlets that can be streamed, culled, and rendered with fine granularity, enabling very high geometric detail within budgets.

**Use.** Large scanned environments, Nanite-like systems, dense rocks, architecture, foliage-adjacent detail, and GPU-driven renderers.

**Ask.** Are meshlets small and coherent enough for efficient culling/LOD without exploding draw or cluster overhead?

**Moves.** Build spatially coherent meshlets, use cluster culling and LOD DAGs or hierarchies, stream detail pages, integrate with materials and shadows, and preserve artist debug visibility.

**Verify.** Measure triangle throughput, culled cluster counts, memory residency, streaming pop, shadow cost, CPU/GPU timelines, and edge/crack artifacts.

**Adjacent.** Mesh shaders, GPU-driven rendering, virtual shadow maps, asset and world streaming.

### Mesh shaders

**Meaning.** Mesh and amplification shaders replace parts of the traditional vertex pipeline with compute-like programmable geometry generation and culling.

**Use.** Meshlet rendering, procedural geometry, fine-grained culling, GPU-driven pipelines, and complex instancing.

**Ask.** Does programmable culling or generation outperform the fixed vertex pipeline enough to justify hardware and complexity constraints?

**Moves.** Cull meshlets in amplification shaders, compact visible work, respect subgroup/shared-memory limits, handle fallback vertex paths, and validate platform support.

**Verify.** Capture triangle throughput, occupancy, draw/dispatch cost, culling correctness, vendor differences, and comparison with conventional or compute-based paths.

**Adjacent.** Virtualized geometry / meshlets, GPU-driven rendering, indirect draws, register pressure / occupancy.

### Alpha to coverage

**Meaning.** Alpha test thresholds are converted into multisample coverage, reducing hard edge artifacts when MSAA is available.

**Use.** Vegetation, fences, hair cards, grids, alpha-tested detail, and anti-aliased cutout geometry.

**Ask.** Does alpha coverage preserve correct effective opacity as mips thin the alpha channel, or do objects shrink and disappear with distance?

**Moves.** Use alpha-to-coverage with MSAA, preserve alpha in mip generation, scale thresholds or use coverage-preserving mips, and validate interaction with TAA.

**Verify.** Inspect foliage/fences at close and far distances, mip transitions, edge quality, noise, temporal stability, memory cost, and comparison with alpha blending.

**Adjacent.** Alpha testing vs alpha blending, mip mapping, MSAA / FXAA / SMAA, temporal stability / flicker.

### Alpha testing vs alpha blending

**Meaning.** Alpha testing discards pixels binary-cutout style, while alpha blending composites fractional transparency but introduces sorting, overdraw, and lighting complexity.

**Use.** Foliage, decals, particles, glass, hair cards, fences, UI, and transparent effects.

**Ask.** Does the surface need correct partial transparency, or is a cutout approximation cheaper and more stable?

**Moves.** Choose alpha testing for opaque cutouts, blending for true translucency, tune alpha mip preservation, control sorting, reduce overdraw, and handle shadows consistently.

**Verify.** Inspect edge quality, sorting errors, overdraw heatmaps, mip thinning, shadow behavior, temporal shimmer, and frame cost in dense scenes.

**Adjacent.** Order-independent transparency, alpha to coverage, overdraw, translucency / transmission.

### Order-independent transparency

**Meaning.** Transparent surfaces are composited without relying on strict back-to-front object sorting, using techniques such as weighted blending or per-pixel fragment lists.

**Use.** Intersecting transparent objects, particles, glass, hair, volumetric effects, and complex overlapping alpha.

**Ask.** Do intersecting transparent layers produce visibly wrong ordering, popping, or artifacts when object sort order changes?

**Moves.** Choose weighted, depth-peeled, linked-list, or hybrid transparency by budget; account for transmittance/color meaning; cap memory; and preserve opaque sorting assumptions separately.

**Verify.** Stress intersecting glass/particles/hair, camera rotation, dynamic ordering, memory usage, precision artifacts, performance, and comparison with sorted reference rendering.

**Adjacent.** Alpha testing vs alpha blending, overdraw, hair and fur strands, refraction.

### Hair and fur strands

**Meaning.** Hair and fur may be represented as strands, cards, shells, or hybrid systems whose lighting, transparency, animation, and LOD behavior differ from ordinary mesh surfaces.

**Use.** Characters, animals, creatures, grooming, close-up cinematics, and performance-sensitive crowds.

**Ask.** Does hair preserve silhouette, strand-level variation, specular directionality, and motion without excessive overdraw or aliasing?

**Moves.** Choose cards/strands/shells by distance and platform, use anisotropic lighting, control alpha sorting, simulate with LOD, and simplify shadows/collisions carefully.

**Verify.** Inspect close-ups, backlit rims, motion, temporal shimmer, transparency sorting, overdraw, memory, skinning integration, and LOD transitions.

**Adjacent.** Anisotropy, alpha testing vs alpha blending, order-independent transparency, skinning / blend shapes.

### Cloth simulation

**Meaning.** Cloth deforms through mass-spring, constraint, continuum, or approximated simulation in response to gravity, wind, collision, and character movement.

**Use.** Clothing, flags, capes, tarps, hair-like soft materials, environmental motion, and interactive props.

**Ask.** Does cloth preserve volume and collision behavior enough to avoid tangling, jitter, tunneling, or constant artist correction?

**Moves.** Use stable constraint solvers, collision capsules/proxies, substeps or iteration budgets, damping, LOD simulation rates, and artist-authored pins/constraints.

**Verify.** Stress fast character motion, wind gusts, camera close-ups, low frame rates, network/replay consistency, worst-frame cost, and self-collision artifacts.

**Adjacent.** Fixed timestep, skinning / blend shapes, wind animation (trunk, branch, leaf), hitches / stutter.

### Skinning / blend shapes

**Meaning.** Mesh vertices deform through weighted skeleton transforms and corrective morph targets, enabling articulated characters and facial animation.

**Use.** Characters, creatures, cloth attachments, facial animation, deformation systems, and animation pipelines.

**Ask.** Do joints, corrective shapes, normals, and LODs preserve volume and silhouette without candy-wrapper collapse or blend-shape popping?

**Moves.** Validate weights and normalization, use corrective blend shapes, transform normals correctly, budget bone influences, synchronize LOD morphs, and test extreme poses.

**Verify.** Inspect joint flexion, twisting, facial phonemes, mirrored assets, GPU skinning cost, animation retargeting, LOD transitions, and edge cases after scaling.

**Adjacent.** Inverse kinematics (IK) / foot planting, motion matching, hair and fur strands, silhouette detail.

### Silhouette detail

**Meaning.** Detail that changes an object's outer contour contributes much more to perceived shape than interior surface detail at the same cost.

**Use.** LOD design, vegetation, rocks, characters, props, tessellation decisions, and distant readability.

**Ask.** Does simplification preserve the object's recognizable outline, or does texture/normal detail remain while the silhouette turns into a low-poly shell?

**Moves.** Allocate vertices to silhouette-critical areas, preserve asymmetry and negative space, use tessellation or displacement selectively, and evaluate LOD from gameplay camera distances.

**Verify.** View objects in profile and against sky/backlight, compare silhouette-only captures, measure triangle distribution, and test recognition at gameplay distances.

**Adjacent.** LOD (level of detail), displacement / tessellation, beveled edges / edge wear, visual hierarchy.

### Beveled edges / edge wear

**Meaning.** Small rounded or worn edges catch highlights and reveal form, scale, and material use that perfectly sharp CG edges miss.

**Use.** Props, architecture, weapons, hard-surface models, scanned-style realism, and stylized readability.

**Ask.** Do edges catch light plausibly at gameplay distance, or do surfaces look razor-sharp, inflated, or uniformly worn regardless of material?

**Moves.** Model or bake meaningful bevels, use weighted normals, drive wear through curvature/exposure masks, scale wear to world size, and avoid baking wear into albedo where lighting should create it.

**Verify.** Inspect highlight response, close/mid-distance readability, normal-map behavior, texture memory, repetition, wear plausibility, and comparison with real references.

**Adjacent.** Weathering / wear masks, normal mapping, silhouette detail, material layering / blending.

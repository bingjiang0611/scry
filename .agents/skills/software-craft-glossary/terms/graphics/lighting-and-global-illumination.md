# Graphics — Lighting and global illumination

Concepts for physically coherent direct and indirect light, real-time approximations, and the artifacts that reveal when lighting is not grounded in the scene.

### PBR (physically based rendering)

**Meaning.** Materials and lights are modeled with energy-conserving, physically motivated parameters so assets behave consistently across lighting conditions.

**Use.** Material authoring, lighting validation, asset pipelines, realism-oriented art direction, and cross-environment consistency.

**Ask.** Do materials remain plausible when moved between sun, indoor light, shadow, and image-based lighting instead of being hand-tuned per scene?

**Moves.** Use measured or bounded albedo, metalness, roughness, and light intensities; validate with reference scenes; and avoid compensating for lighting errors in textures.

**Verify.** Inspect material test spheres/Macbeth charts under known lighting, compare photographic references, and check energy conservation in bright and grazing angles.

**Adjacent.** Roughness / metalness workflow, image-based lighting (IBL), reference matching (photo targets), linear color space.

### Linear color space

**Meaning.** Lighting math is performed in linear radiance-like values rather than display-encoded gamma values.

**Use.** Shading, blending, mip generation, color grading, bloom, physically based lighting, and asset import.

**Ask.** Are textures, frame buffers, and math correctly tagged so addition and interpolation happen before display transform rather than after it?

**Moves.** Convert albedo inputs to linear, keep lighting and post-processing in linear HDR, use correct sRGB hardware conversions, and audit custom blending and tooling.

**Verify.** Compare gray ramps, light falloff, mip generation, transparent blending, and screenshots against known linear-synthesis references.

**Adjacent.** HDR rendering, tone mapping (ACES / AgX), color grading / LUT, PBR (physically based rendering).

### HDR rendering

**Meaning.** Lighting is represented over a high dynamic range before tone mapping or display output, preserving intense light and deep shadow information.

**Use.** Sunlight, emissive materials, bloom, exposure adaptation, volumetrics, reflections, and HDR displays.

**Ask.** Are luminance ranges physically plausible and preserved long enough for exposure, bloom, and tone mapping to make intentional choices?

**Moves.** Use floating-point or sufficiently deep packed buffers, choose scene units, clamp only where necessary, validate NaN/infinity handling, and tune post-effects in HDR space.

**Verify.** Inspect extreme highlights, dark-detail retention, bloom thresholds, histogram behavior, precision banding, and output on SDR and HDR displays.

**Adjacent.** Linear color space, exposure / eye adaptation, tone mapping (ACES / AgX), bloom / glare.

### Global illumination (GI)

**Meaning.** Light arriving indirectly after interacting with surfaces is represented so shadowed areas receive believable environmental illumination.

**Use.** Indoor realism, bounce color, contact grounding, open-world lighting, mood consistency, and material validation.

**Ask.** Do shadowed regions flatten to black or constant ambient, and does indirect light respond to scene color, openings, and time of day?

**Moves.** Choose baked, probe, voxel, screen-space, or ray-traced GI by scene dynamism and budget; validate scale, leakage, update rate, and interaction with direct light.

**Verify.** Compare GI on/off A/B captures, inspect corners and moving objects, test time-of-day changes, and measure frame-time/memory cost.

**Adjacent.** Multi-bounce GI, light probes, screen-space GI (SSGI), ray tracing (hardware ray queries).

### Multi-bounce GI

**Meaning.** Indirect light is propagated through more than one surface interaction, capturing color bleeding and energy redistribution that single-bounce approximations miss.

**Use.** Interiors, colored walls, caves, dense foliage, high-end GI, and reference-quality lighting comparison.

**Ask.** Are bright surfaces visually illuminating nearby surfaces after the first bounce, or does indirect lighting stop too abruptly?

**Moves.** Iterate probe/voxel/path-traced propagation, use energy-conserving albedo, bound update cost, and compare approximation order against a path-traced reference.

**Verify.** Inspect color bleeding in corners and enclosed spaces, convergence over frames, light leakage, and differences between one-bounce and multi-bounce references.

**Adjacent.** Global illumination (GI), path tracing, radiance cache / irradiance cache, energy compensation.

### Path tracing

**Meaning.** Light transport is estimated by tracing random light paths and integrating their contributions, producing unbiased reference images as samples accumulate.

**Use.** Ground-truth rendering, high-end real-time modes, cinematic lighting, material validation, and comparison for approximations.

**Ask.** Is the image noise, bias, or performance cost acceptable for the intended interactive use, or is path tracing mainly a reference target?

**Moves.** Use importance sampling, next-event estimation, Russian roulette, denoising, accumulation, and careful material/light consistency; avoid treating low-sample output as final truth.

**Verify.** Measure convergence over sample count, compare energy and caustics against references, inspect denoiser artifacts, and capture frame-time cost at target resolution.

**Adjacent.** Importance sampling, next-event estimation, Russian roulette, denoising (SVGF / a-trous).

### Ray tracing (hardware ray queries)

**Meaning.** GPU hardware intersects rays with acceleration structures for visibility, lighting, reflections, or arbitrary scene queries inside shaders.

**Use.** Shadows, reflections, GI, ambient occlusion, audio/physics queries, and hybrid rendering pipelines.

**Ask.** Which effect benefits enough from geometrically correct rays to justify acceleration-structure memory, traversal cost, and implementation complexity?

**Moves.** Choose ray counts and distances carefully, combine with screen-space/probe fallbacks, manage BLAS/TLAS updates, and validate shader divergence and coherence.

**Verify.** Capture GPU timings per ray effect, inspect acceleration-structure build/update cost, artifact behavior at low sample counts, and hardware scaling.

**Adjacent.** BVH / BLAS / TLAS, ray-traced shadows, ray-traced reflections, denoising (SVGF / a-trous).

### BVH / BLAS / TLAS

**Meaning.** Bounding volume hierarchies accelerate ray intersection; bottom-level structures represent geometry and top-level structures arrange instances in the scene.

**Use.** Hardware ray tracing, visibility queries, physics rays, dynamic instances, and memory/performance planning.

**Ask.** Are acceleration structures rebuilt or updated at the right granularity when meshes move, deform, stream, or change material visibility?

**Moves.** Use BLAS compaction or updates where supported, batch TLAS rebuilds, instance repeated geometry, and account for skinned/procedural geometry separately.

**Verify.** Measure build/update time, memory footprint, traversal performance, streaming transitions, and correctness after deformation or transform changes.

**Adjacent.** Ray tracing (hardware ray queries), virtualized geometry / meshlets, asset and world streaming, profiling / GPU timers.

### Radiance cache / irradiance cache

**Meaning.** Expensive indirect lighting samples are stored spatially or directionally and reused across pixels, frames, or nearby surfaces.

**Use.** Probe lighting, GI, volumetrics, curved surfaces, ray-traced diffuse lighting, and performance scaling.

**Ask.** Does reuse smooth noise without causing visible leakage, lag, or incorrect response to moving lights and geometry?

**Moves.** Choose cache placement and orientation, weight by distance/normal/visibility, update incrementally, invalidate on scene change, and clamp stale contributions.

**Verify.** Inspect moving lights, opening doors, thin walls, animated characters, convergence speed, memory use, and temporal flicker.

**Adjacent.** Light probes, DDGI (dynamic diffuse GI probes), temporal stability / flicker, multi-bounce GI.

### DDGI (dynamic diffuse GI probes)

**Meaning.** A grid of probes stores visibility-aware irradiance gathered with ray tracing or rasterization and updates dynamically as lighting or geometry changes.

**Use.** Dynamic diffuse GI in open worlds and interiors without fully baked lightmaps.

**Ask.** Does the probe volume cover gameplay spaces at sufficient density without leaking through walls or reacting too slowly?

**Moves.** Tune probe spacing and update budget, use visibility-aware weighting, scroll volumes with the camera, handle relocatable geometry, and blend volume boundaries.

**Verify.** Inspect thin-wall leakage, moving lights, dynamic objects, camera cuts, probe-density stress scenes, memory, and update cost.

**Adjacent.** Light probes, radiance cache / irradiance cache, ray tracing (hardware ray queries), global illumination (GI).

### Surfels

**Meaning.** Small surface patches or point-like scene samples act as carriers for geometry, lighting, or radiance-cache information.

**Use.** Dynamic GI, world-space caching, global illumination acceleration, destruction, and scenes where mesh topology is unsuitable for probes.

**Ask.** Do surfels represent surface coverage densely and stably enough without popping, holes, or runaway memory?

**Moves.** Spawn surfels from visible geometry, distribute by screen/world scale, update lighting incrementally, cull or merge distant surfels, and validate lifetime rules.

**Verify.** Inspect coverage under motion, lighting response, disocclusion, memory growth, update cost, and artifacts on thin or highly detailed geometry.

**Adjacent.** Radiance cache / irradiance cache, DDGI (dynamic diffuse GI probes), voxel GI, disocclusion.

### Voxel GI

**Meaning.** Scene geometry or lighting is represented in a voxel grid so indirect illumination and visibility can be queried coarsely in real time.

**Use.** Dynamic GI, large-scale occlusion, emissive lighting, destruction, and stylized or experimental renderers.

**Ask.** Is voxel resolution high enough for meaningful detail without making memory and update cost dominate the renderer?

**Moves.** Use clipmaps or cascades, voxelize selectively, filter anisotropically, update changing regions, and combine with probes or ray tracing for detail.

**Verify.** Inspect leakage through thin walls, aliasing at voxel boundaries, update hitches, memory use, and accuracy against path-traced references.

**Adjacent.** DDGI (dynamic diffuse GI probes), surfels, global illumination (GI), ambient occlusion (SSAO / GTAO / RTAO).

### Screen-space GI (SSGI)

**Meaning.** Indirect lighting is estimated using only depth, normals, color, or visibility information visible on screen.

**Use.** Cost-sensitive diffuse GI, contact color bleeding, and enhancement of already rendered scenes without full scene ray tracing.

**Ask.** How much of the important indirect light comes from off-screen or occluded geometry that the method cannot know about?

**Moves.** Use stochastic screen-space marching, temporal accumulation, hierarchical depth, thickness assumptions, and fallback ambient or probe lighting off-screen.

**Verify.** Test camera rotation, screen edges, thin geometry, disocclusion, glossy surfaces, temporal noise, and comparison against world-space GI.

**Adjacent.** Screen-space reflections (SSR), disocclusion, global illumination (GI), hierarchical Z-buffer (HZB).

### ReSTIR (DI / GI)

**Meaning.** Reservoir sampling reuses light candidates spatially and temporally to select high-value samples for direct or global illumination with fewer rays.

**Use.** Many dynamic lights, ray-traced direct lighting, glossy/indirect sampling, and real-time path-traced effects.

**Ask.** Does reservoir reuse improve sample quality without creating correlation artifacts, lag, or bias that breaks scene lighting?

**Moves.** Cap reservoir ages, validate unbiased or controlled-bias assumptions, spatially reuse carefully, combine with denoising, and handle changing lights/geometry.

**Verify.** Compare equal-cost images against naive sampling, inspect moving-light response, noise correlation, temporal flicker, and energy differences.

**Adjacent.** Importance sampling, denoising (SVGF / a-trous), path tracing, ray tracing (hardware ray queries).

### Importance sampling

**Meaning.** Random samples are concentrated where the lighting integrand is likely to contribute most, reducing variance for the same sample count.

**Use.** Area lights, environment lighting, BRDF sampling, participating media, path tracing, and real-time stochastic effects.

**Ask.** Are samples distributed according to light intensity, material response, visibility, or a useful approximation instead of uniform convenience?

**Moves.** Sample lights and BRDF lobes proportionally, use multiple importance sampling where needed, build environment-map tables, and validate probability density calculations.

**Verify.** Compare variance at equal sample counts, inspect bright versus dim light discovery, energy conservation, and edge cases such as zero or negative weights.

**Adjacent.** Next-event estimation, ReSTIR (DI / GI), blue noise / dithering, path tracing.

### Next-event estimation

**Meaning.** At each path vertex, direct connections to light sources are sampled explicitly instead of waiting for random paths to hit them.

**Use.** Path tracing, direct lighting, small or bright light sources, and noise reduction.

**Ask.** Is direct illumination being sampled deterministically enough that small lights do not appear only as sparse fireflies?

**Moves.** Connect shadow rays to lights, combine with material sampling through multiple importance sampling, handle visibility and transparency carefully, and avoid double-counting light hits.

**Verify.** Compare convergence and fireflies with and without next-event estimation, especially for small area lights, glossy surfaces, and occluded interiors.

**Adjacent.** Importance sampling, path tracing, Russian roulette, denoising (SVGF / a-trous).

### Russian roulette

**Meaning.** Low-contribution paths are probabilistically terminated while surviving paths are reweighted, controlling cost without systematic energy loss.

**Use.** Path tracing, multi-bounce GI, volumetric scattering, and deep recursive integrators.

**Ask.** Is path termination aggressive enough to save cost but conservative enough to avoid missing important indirect light or causing fireflies?

**Moves.** Base survival probability on throughput or path depth, clamp extreme weights, avoid termination for visually critical paths, and combine with other variance-reduction methods.

**Verify.** Compare average path depth, render time, noise, energy conservation, and bright rare-path artifacts across scenes.

**Adjacent.** Path tracing, importance sampling, multi-bounce GI, denoising (SVGF / a-trous).

### Light probes

**Meaning.** Light probes / reflection probes are sampled representations of indirect light or reflections placed through a scene. More precisely, light probes store incident illumination for dynamic objects, while reflection probes store a local environment image for specular response.

**Use.** Precomputed or dynamically updated samples store incident light at positions in space for use by dynamic objects.

**Use.** Character grounding, moving props, baked GI integration, ambient lighting, reflections support, and mixed static/dynamic scenes.

**Ask.** Do moving objects pick up lighting consistent with nearby static surfaces, or do they float with flat or mismatched illumination?

**Moves.** Place probes where lighting changes, interpolate with visibility or geometric weighting, handle seams and occlusion, update dynamic probes within budget, and validate character response.

**Verify.** Walk test objects through doorways, colored-light regions, shadows, and vertical transitions; compare against path-traced or baked references.

**Adjacent.** Image-based lighting (IBL), DDGI (dynamic diffuse GI probes), radiance cache / irradiance cache, Reflection probes / box projection.

### Image-based lighting (IBL)

**Meaning.** Environment maps provide distant incident light for diffuse and specular shading, often prefiltered by roughness.

**Use.** Outdoor lighting, sky reflection response, material validation, product rendering, and consistent ambient illumination.

**Ask.** Do material roughness and metalness respond believably to the environment, and is IBL intensity balanced with analytic sun and sky light?

**Moves.** Use radiometrically consistent HDR environments, prefilter mip chains correctly, align exposure with scene lights, and avoid double-counting sky illumination.

**Verify.** Validate chrome/diffuse/roughness spheres, compare photographed reference materials, inspect mip seams and energy conservation across roughness values.

**Adjacent.** Physically based sun and sky intensity, light probes, linear color space, PBR (physically based rendering).

### Area lights

**Meaning.** Lights emit from nonzero surface area, producing soft shadows, broad highlights, and more realistic local illumination than point lights.

**Use.** Windows, panels, softboxes, signage, cinematic lighting, and realistic interiors.

**Ask.** Do highlight size and shadow softness respond to the emitter size and distance as expected?

**Moves.** Use linearly transformed cosines, polygonal-light methods, ray tracing, or carefully faked approximations based on budget; account for energy conservation and shadowing.

**Verify.** Compare penumbra size, highlight shape, grazing-angle behavior, performance, and artifacts against reference renders or photographs.

**Adjacent.** Photometric lights / IES profiles, ray-traced shadows, glossy reflections, PBR (physically based rendering).

### Photometric lights / IES profiles

**Meaning.** Measured luminous-intensity distributions describe how real fixtures emit light directionally rather than treating every local light as uniform.

**Use.** Architectural scenes, realistic interiors, streetlights, vehicle lights, theaters, and reference-matched lighting.

**Ask.** Does the fixture's pool, falloff, and directionality match the physical luminaire rather than a generic cone or point?

**Moves.** Import IES profiles with correct units and orientation, preserve physical intensity, validate light cookies or masks separately, and avoid artistic scaling that silently breaks exposure.

**Verify.** Compare wall/floor intensity patterns and falloff against manufacturer charts or reference photographs under controlled exposure.

**Adjacent.** Area lights, physically based sun and sky intensity, reference matching (photo targets), PBR (physically based rendering).

### Light clustering / tiled lighting

**Meaning.** Lights are assigned to screen tiles or view-space clusters so each pixel evaluates only lights likely to affect it.

**Use.** Forward+ and clustered deferred rendering, many dynamic lights, particles, interiors, and bandwidth-constrained renderers.

**Ask.** Is shading cost driven by all lights in the scene or only the lights intersecting a pixel's tile/cluster?

**Moves.** Build tiled or clustered light lists, bound light influence accurately, support shadows and cookies selectively, and tune tile size/depth slicing by hardware.

**Verify.** Measure light-culling cost, per-pixel light counts, false positives at depth discontinuities, frame time, and worst-case scenes with many overlapping lights.

**Adjacent.** Overdraw, bandwidth-bound / fill-rate-bound, profiling / GPU timers, draw calls.

### Emissive surfaces

**Meaning.** Materials emit light energy directly and may contribute to bloom, reflections, or scene illumination depending on renderer support.

**Use.** Screens, neon, LEDs, lava, magical effects, vehicle lights, signage, and UI-like world elements.

**Ask.** Is an emissive surface merely bright on screen, or does it plausibly affect nearby geometry when it is meant to be a real light source?

**Moves.** Use physical or consistent intensity units, include important emitters in GI/light sampling where feasible, control bloom thresholds, and use proxy lights for expensive large emitters.

**Verify.** Inspect nearby bounce light, reflection response, bloom halos, exposure adaptation, energy blowout, and behavior when the emitter animates or turns off.

**Adjacent.** Bloom / glare, area lights, global illumination (GI), HDR rendering.

### Caustics

**Meaning.** Light focused by reflection or refraction creates concentrated patterns such as rippling water lines, glass brightness, or curved specular paths.

**Use.** Water, glass, gems, shiny curved surfaces, underwater scenes, and high-end lighting realism.

**Ask.** Are expected concentrated light patterns absent or faked so weakly that transparent objects feel visually disconnected from illumination?

**Moves.** Use photon mapping, specialized ray/path techniques, projected textures, decals, or procedural approximations according to budget and scene importance.

**Verify.** Compare reference photographs or path-traced renders, inspect animation coherence, energy plausibility, light leakage, and cost under motion.

**Adjacent.** Refraction, underwater scattering / absorption, path tracing, glossy reflections.

### Physically based sun and sky intensity

**Meaning.** Sun, sky, exposure, and atmospheric effects use coherent physical magnitudes or carefully scaled units rather than unrelated artistic numbers.

**Use.** Outdoor lighting, time of day, HDR exposure, weather transitions, material validation, and believable day-night cycles.

**Ask.** Does outdoor exposure remain plausible when sun elevation, clouds, or sky model changes, or do artists compensate separately for every condition?

**Moves.** Establish scene units, use measured sun/sky luminance ranges as a baseline, couple exposure and atmosphere parameters, and document intentional stylized deviations.

**Verify.** Compare material luminance and camera exposure across noon, sunset, overcast, and night references; inspect highlight blowout and shadow readability.

**Adjacent.** Physically based sky / atmospheric scattering, exposure / eye adaptation, image-based lighting (IBL), HDR rendering.

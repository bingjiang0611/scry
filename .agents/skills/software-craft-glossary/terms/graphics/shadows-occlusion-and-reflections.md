# Graphics — Shadows, occlusion, and reflections

Concepts for grounding objects with shadowing, contact, and reflected light while controlling the artifacts and cost of each approximation.

### Shadow maps

**Meaning.** Depth rendered from a light's viewpoint is compared with scene depth to determine whether surfaces are shadowed.

**Use.** Directional, spot, and point lights; dynamic scenes; characters; vegetation; and most real-time renderers.

**Ask.** Does resolution, texel distribution, filtering, and update frequency match the light's visual importance and scene scale?

**Moves.** Fit the shadow frustum tightly, use appropriate resolution and filtering, cache static portions, update dynamically within budget, and visualize depth precision.

**Verify.** Inspect aliasing, shimmering, bias artifacts, update cost, memory use, and shadow quality at worst-case camera/light angles.

**Adjacent.** Cascaded shadow maps, shadow bias / acne / peter-panning, PCF / PCSS soft shadows, virtual shadow maps.

### Cascaded shadow maps

**Meaning.** Directional-light shadows are split into camera-depth cascades so nearby surfaces receive more shadow-map resolution than distant surfaces.

**Use.** Sun shadows in open worlds, large outdoor scenes, and long view distances.

**Ask.** Are cascade boundaries placed for useful detail rather than visible bands, swimming, or wasted resolution?

**Moves.** Tune split scheme and distances, stabilize texel snapping, blend or transition cascades carefully, cull shadow casters per cascade, and expose quality scaling.

**Verify.** Inspect shadow texel size, cascade transitions during camera motion, distant shadow cutoff, frame cost, and shimmering on foliage and thin geometry.

**Adjacent.** Shadow maps, virtual shadow maps, temporal stability / flicker, culling (frustum, occlusion, distance, small-object).

### Virtual shadow maps

**Meaning.** Very high-resolution shadow data is allocated and rendered in pages or tiles only where needed, often alongside virtualized geometry.

**Use.** Large detailed scenes, high-end engines, dense geometry, and consistent sun/local-light shadow quality.

**Ask.** Does page allocation keep visible detail sharp without thrashing, excessive feedback latency, or unbounded memory use?

**Moves.** Manage physical page pools, cache static pages, prioritize visible or changing regions, handle LOD/meshlet interaction, and provide fallback quality tiers.

**Verify.** Inspect page misses, one-frame lag, memory residency, shadow resolution, cache invalidation, update cost, and behavior during camera cuts.

**Adjacent.** Virtualized geometry / meshlets, shadow maps, asset and world streaming, memory pools / allocation-free frames.

### Ray-traced shadows

**Meaning.** Shadow visibility is computed by tracing rays toward lights instead of sampling shadow maps.

**Use.** Accurate soft shadows, complex occluders, area lights, high-end rendering, and hybrid pipelines.

**Ask.** Is geometric correctness worth ray cost and noise compared with a sufficiently good shadow-map implementation?

**Moves.** Limit ray counts and distances, denoise or accumulate temporally, update acceleration structures correctly, and combine with raster shadow fallbacks by light importance.

**Verify.** Measure ray pass time, BLAS/TLAS update cost, noise at low sample counts, shadow softness correctness, and behavior for alpha-tested or skinned geometry.

**Adjacent.** Ray tracing (hardware ray queries), area lights, denoising (SVGF / a-trous), PCF / PCSS soft shadows.

### PCF / PCSS soft shadows

**Meaning.** Percentage-closer filtering smooths binary shadow-map tests; percentage-closer soft shadows scale filtering by estimated blocker distance and light size.

**Use.** Real-time soft sun and spot shadows, cinematic quality, and shadow aliasing reduction.

**Ask.** Does softness vary physically enough to sell light size without excessive blur, noise, or loss of contact detail?

**Moves.** Use rotated Poisson or blue-noise samples, tune kernel size and blocker search, handle cascade seams, and preserve sharp contact shadows where needed.

**Verify.** Inspect penumbra width with blocker distance, temporal noise, aliasing, performance, and artifacts on thin geometry and foliage.

**Adjacent.** Shadow maps, ray-traced shadows, blue noise / dithering, shadow bias / acne / peter-panning.

### Contact shadows

**Meaning.** Short-range shadows add grounding detail that broad shadow systems miss, usually through screen-space, ray, or signed-distance approximations.

**Use.** Feet, object bases, wall contacts, small props, grass interaction, and high-frequency lighting detail.

**Ask.** Do objects still float even though large-scale shadows are correct, especially near contact points?

**Moves.** Trace short screen-space or scene rays, limit length and cost, combine rather than double-count existing shadows, and fade with distance or uncertainty.

**Verify.** Inspect object grounding, halo artifacts, screen-edge failure, thin geometry behavior, temporal stability, and performance in dense scenes.

**Adjacent.** Ambient occlusion (SSAO / GTAO / RTAO), capsule shadows (characters), screen-space reflections (SSR), ray-traced shadows.

### Shadow bias / acne / peter-panning

**Meaning.** Shadow-map depth comparison requires bias; too little causes surface acne, while too much detaches shadows from casters, called peter-panning.

**Use.** Every shadow-map implementation, especially thin geometry, slopes, low-resolution maps, and large cascades.

**Ask.** Does the scene show striped self-shadowing, light leaking through contact points, or shadows floating away from objects?

**Moves.** Tune constant, slope-scaled, normal-offset, and receiver-plane biases together; use consistent depth precision; and validate per light rather than copying global values.

**Verify.** Inspect grazing angles, thin walls, character contact, normal variation, cascade scales, and depth precision artifacts in A/B captures.

**Adjacent.** Shadow maps, cascaded shadow maps, contact shadows, texel density.

### Ambient occlusion (SSAO / GTAO / RTAO)

**Meaning.** Ambient occlusion darkens creases and contact regions where diffuse environmental light is geometrically blocked; implementations use screen space, horizon estimation, or rays.

**Use.** Grounding objects, enhancing depth, interior detail, foliage, props, and diffuse lighting realism.

**Ask.** Does occlusion represent actual accessibility to sky/environment light, or is it merely a cosmetic darkening filter that creates halos and flat contact bands?

**Moves.** Choose SSAO, GTAO, or RTAO by budget; use correct normals and thickness assumptions; combine with bent normals or specular occlusion; and avoid double-counting baked occlusion.

**Verify.** Inspect contact quality, halos, screen-edge artifacts, temporal noise, thin geometry, performance, and comparison with path-traced diffuse visibility.

**Adjacent.** Bent normals, specular occlusion, contact shadows, ray tracing (hardware ray queries).

### Specular occlusion

**Meaning.** Reflections and glossy environment lighting are attenuated where geometry blocks incident specular directions.

**Use.** Creases, metallic objects, rough surfaces, cavities, environment reflections, and preventing unnaturally bright recessed highlights.

**Ask.** Do cavities still mirror the whole sky or environment even though little of it can reach the surface?

**Moves.** Derive occlusion from AO, bent cones, material cavities, or ray visibility; weight by roughness and direction; and avoid multiplying unrelated baked factors blindly.

**Verify.** Inspect glossy cavities, metallic edges, roughness variation, double-darkening, energy conservation, and comparison with ray-traced reference lighting.

**Adjacent.** Ambient occlusion (SSAO / GTAO / RTAO), bent normals, glossy reflections, image-based lighting (IBL).

### Bent normals

**Meaning.** A direction representing the least-occluded or average visible hemisphere replaces the geometric normal when sampling ambient or indirect light.

**Use.** Diffuse GI, reflection probes, IBL, AO-aware shading, characters, and baked cavity response.

**Ask.** Does indirect light direction respond to nearby geometry rather than always sampling as if the whole hemisphere were open?

**Moves.** Bake or compute bent normals consistently, store them with correct tangent-space transforms, combine with occlusion strength, and update dynamic approximations carefully.

**Verify.** Inspect colored bounce direction, cavity lighting, probe sampling, normal-map interaction, and mismatches under rotations or mirrored geometry.

**Adjacent.** Ambient occlusion (SSAO / GTAO / RTAO), specular occlusion, light probes, normal mapping.

### Capsule shadows (characters)

**Meaning.** Approximate capsule occluders produce soft directional or ambient shadows for characters without full mesh shadow cost.

**Use.** Third-person characters, crowds, dynamic creatures, mobile rendering, and grounding when full shadows are disabled or insufficient.

**Ask.** Do characters remain grounded and directional enough without exact self-shadow detail or double-darkening?

**Moves.** Fit capsules to skeletons, blend capsule shadows with full shadows, fade by distance/LOD, and avoid shadowing the caster incorrectly.

**Verify.** Inspect foot contact, jumping, crouching, crowd density, LOD transitions, light direction consistency, and performance scaling.

**Adjacent.** Contact shadows, LOD (level of detail), shadow maps, skinning / blend shapes.

### Screen-space reflections (SSR)

**Meaning.** Reflections are computed by marching through the current frame's depth/color information, so only visible scene content can be reflected accurately.

**Use.** Wet floors, glossy interiors, water, metal, mirrors with limited importance, and cost-sensitive reflections.

**Ask.** What happens when the reflected object is off-screen, behind the camera, occluded, or too thin to intersect reliably?

**Moves.** March hierarchical depth, use thickness and roughness-aware reuse, fade at screen edges and grazing angles, and fall back to probes or ray tracing where SSR fails.

**Verify.** Test camera rotation, reflections of off-screen objects, disocclusion, noisy glossy surfaces, temporal flicker, and performance at high resolution.

**Adjacent.** Disocclusion, hybrid reflections (screen-space + ray traced + probe fallback), glossy reflections, screen-space GI (SSGI).

### Ray-traced reflections

**Meaning.** Reflection rays intersect scene geometry through acceleration structures, allowing correct off-screen and occluded reflections within the represented scene.

**Use.** Mirrors, glossy materials, wet surfaces, high-end rendering, and accurate curved reflections.

**Ask.** Which materials need geometric reflection accuracy enough to justify ray cost, acceleration-structure memory, and denoising artifacts?

**Moves.** Select materials and roughness ranges carefully, shoot limited rays, use importance sampling and denoising, include fallback probes, and control what ray visibility sees.

**Verify.** Inspect rough/noisy reflections, thin geometry, alpha-tested surfaces, skinned objects, off-screen correctness, temporal stability, and GPU timings.

**Adjacent.** Ray tracing (hardware ray queries), glossy reflections, denoising (SVGF / a-trous), hybrid reflections (screen-space + ray traced + probe fallback).

### Planar reflections

**Meaning.** A reflected scene is rendered or projected across a plane, giving high-quality mirror-like reflections for flat surfaces at extra scene-render cost.

**Use.** Mirrors, calm water, polished floors, ice, and limited planar surfaces where correctness matters.

**Ask.** Is the reflected plane important enough to pay for rendering some or all of the scene a second time?

**Moves.** Clip geometry to the plane, render reduced-resolution or simplified reflection passes, cull aggressively, match exposure/post effects, and limit simultaneous planes.

**Verify.** Compare reflection alignment, parallax, resolution, missing effects, recursion behavior, frame cost, and artifacts at oblique viewing angles.

**Adjacent.** Reflection probes / box projection, screen-space reflections (SSR), refraction, culling (frustum, occlusion, distance, small-object).

### Reflection probes / box projection

**Meaning.** Captured environment images around a point provide reflections, often warped against a local box volume to approximate parallax.

**Use.** Static or semi-static interiors, glossy props, fallback reflections, baked lighting pipelines, and low-cost environment response.

**Ask.** Do reflections align with nearby walls and objects, or do they swim, intersect incorrectly, or reveal the probe capture position?

**Moves.** Place probes at meaningful volumes, use box or sphere projection, blend boundaries carefully, update dynamic changes selectively, and validate capture exposure/resolution.

**Verify.** Walk reflective spheres through rooms and transitions; inspect seam blending, parallax, resolution, stale capture artifacts, and behavior near thin walls.

**Adjacent.** Light probes, image-based lighting (IBL), hybrid reflections (screen-space + ray traced + probe fallback), glossy reflections.

### Glossy reflections

**Meaning.** Rough surfaces reflect a blurred or spread version of the environment rather than a mirror-sharp image.

**Use.** Brushed metal, wet rough surfaces, plastic, wood, stone, and physically based material response.

**Ask.** Does reflection blur increase coherently with roughness and viewing angle instead of using one arbitrary blur level?

**Moves.** Prefilter environment maps or importance-sample reflection lobes, account for Fresnel and energy compensation, choose ray/SSR/probe fallback by roughness, and preserve normal-map response.

**Verify.** Inspect highlight spread, mip seams, temporal noise, roughness sweeps, grazing angles, energy conservation, and comparison with reference materials.

**Adjacent.** GGX / microfacet model, roughness / metalness workflow, specular occlusion, hybrid reflections (screen-space + ray traced + probe fallback).

### Hybrid reflections (screen-space + ray traced + probe fallback)

**Meaning.** A reflection system combines screen-space detail, ray-traced off-screen correctness, and probe or environment fallback according to confidence and material cost.

**Use.** Production renderers that need better-than-SSR quality without tracing every reflection ray.

**Ask.** Is the transition between methods stable and consistent, or do reflections pop, double up, or change brightness when confidence changes?

**Moves.** Define confidence weights by ray hit, screen validity, roughness, and distance; avoid double-counting; synchronize exposure/color; and visualize fallback selection for debugging.

**Verify.** Inspect camera rotation, disocclusion, thin geometry, wet ground, roughness sweeps, temporal flicker, frame cost, and A/B captures at reflection-method boundaries.

**Adjacent.** Screen-space reflections (SSR), ray-traced reflections, reflection probes / box projection, disocclusion.

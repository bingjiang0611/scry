# Graphics — Anti-aliasing and image stability

Concepts for keeping edges, detail, lighting, and motion stable over time instead of shimmering, crawling, or dissolving into noise.

### Image stability

**Meaning.** The rendered image remains temporally coherent as the camera, objects, lighting, and resolution change, without flicker, crawling, boiling, or sudden pops.

**Use.** Vegetation, specular detail, thin geometry, upscaling, temporal effects, ray tracing denoisers, and overall visual quality review.

**Ask.** Does a static camera produce a stable image, and does motion resolve predictably instead of shimmering or boiling?

**Moves.** Control sampling randomness, improve motion vectors and reprojection, stabilize LOD/material transitions, filter aliases at the correct stage, and validate dynamic resolution interaction.

**Verify.** Capture still-camera pixel variance, slow/fast motion videos, vegetation and specular stress scenes, p99 frame-time impact, and before/after A/B clips.

**Adjacent.** Temporal stability / flicker, TAA (temporal anti-aliasing), specular aliasing, A/B captures.

### TAA (temporal anti-aliasing)

**Meaning.** Temporal anti-aliasing reuses subpixel samples from previous frames through reprojection to smooth edges and shading aliases.

**Use.** Modern deferred renderers, thin geometry, specular stability, subpixel detail, and high-frequency scene content.

**Ask.** Are history confidence, rejection, and motion vectors accurate enough to smooth aliases without ghosting or smearing?

**Moves.** Jitter samples deliberately, validate depth/motion-based rejection, clamp or clip history carefully, handle transparency and particles, and tune sharpening conservatively.

**Verify.** Inspect static edges, rotating thin geometry, alpha-tested foliage, particles, camera cuts, character motion, ghosting, and vegetation shimmer.

**Adjacent.** Ghosting, motion vectors, disocclusion, image stability.

### TAAU / temporal upscaling

**Meaning.** Temporal reconstruction renders below output resolution and uses accumulated history to reconstruct a higher-resolution image.

**Use.** Dynamic resolution, performance scaling, consoles, handhelds, ray tracing modes, and high-resolution output.

**Ask.** Does reconstruction recover stable detail rather than merely blurring a low-resolution image upward?

**Moves.** Control input jitter and mip bias, validate motion vectors and disocclusion response, tune sharpness, render UI natively where possible, and coordinate with dynamic resolution.

**Verify.** Compare native and upscaled captures at motion and rest, inspect text-like detail, vegetation, particles, thin geometry, frame-time savings, and artifact frequency.

**Adjacent.** Dynamic resolution / upscaling, TAA (temporal anti-aliasing), image stability, motion vectors.

### MSAA / FXAA / SMAA

**Meaning.** MSAA samples geometry coverage multiple times per pixel, while FXAA and SMAA are post-process edge-smoothing methods with lower geometric cost but less true detail recovery.

**Use.** Forward rendering, VR, simple pipelines, fallback quality modes, and comparisons with temporal methods.

**Ask.** Is the dominant aliasing geometric edge crawl, shader/specular sparkle, or temporal instability that these methods cannot solve?

**Moves.** Choose MSAA for geometric edges where affordable, use SMAA/FXAA as low-cost post-process fallbacks, combine carefully with TAA, and avoid expecting them to fix shading aliasing.

**Verify.** Compare edge quality, texture/specular shimmer, HUD interaction, memory/bandwidth cost, and frame time across resolutions and content types.

**Adjacent.** TAA (temporal anti-aliasing), specular aliasing, bandwidth-bound / fill-rate-bound, image stability.

### Ghosting

**Meaning.** Stale temporal history leaves trailing copies or smears behind moving objects, camera cuts, or disoccluded content.

**Use.** TAA, temporal upscaling, denoisers, motion blur, volumetrics, and reprojected effects.

**Ask.** Where does reused history no longer correspond to the current surface, object, lighting, or depth?

**Moves.** Improve motion vectors, depth/normal/object-ID rejection, history clipping, disocclusion detection, and reset logic for cuts, teleports, and large lighting changes.

**Verify.** Test fast moving characters, rotating camera, projectiles, teleports, cutscenes, particles, alpha-tested foliage, and slow-motion captures.

**Adjacent.** Disocclusion, motion vectors, TAA (temporal anti-aliasing), temporal stability / flicker.

### Disocclusion

**Meaning.** Newly visible surfaces have no valid previous-frame history because they were hidden, outside the frame, or otherwise unrendered before.

**Use.** Temporal AA, upscaling, SSR, temporal denoisers, camera motion, object motion, and reprojection debugging.

**Ask.** What fallback or reconstruction path is used when temporal history is missing rather than merely inaccurate?

**Moves.** Detect disocclusion using depth, object IDs, motion vectors, and screen bounds; use spatial filtering, lower-confidence blending, or extra samples; and reset history after camera cuts.

**Verify.** Inspect edges of moving objects, fast camera turns, screen borders, thin geometry, first frames after teleport, and debug confidence visualizations.

**Adjacent.** Ghosting, motion vectors, screen-space reflections (SSR), TAA (temporal anti-aliasing).

### Motion vectors

**Meaning.** Per-pixel vectors describe where surface points moved since the previous frame, enabling temporal reprojection and motion blur.

**Use.** TAA, upscaling, motion blur, temporal effects, denoising, and reprojection validation.

**Ask.** Are vectors generated for camera motion, skeletal deformation, rigid objects, particles, and material-driven movement in the same coordinate and precision conventions?

**Moves.** Render accurate object and camera motion vectors, handle skinning/procedural motion, validate signs and scaling, use sufficient precision, and visualize them during debugging.

**Verify.** Test rotating rigid bodies, skinned characters, scrolling materials, teleports, camera cuts, low frame rates, and vector debug overlays against known motion.

**Adjacent.** TAA (temporal anti-aliasing), motion blur, disocclusion, ghosting.

### Denoising (SVGF / a-trous)

**Meaning.** Spatial and temporal filtering reduces noise in low-sample ray-traced or stochastic effects while trying to preserve edges, detail, and motion response.

**Use.** Ray-traced shadows, reflections, GI, ambient occlusion, path tracing, volumetrics, and ReSTIR pipelines.

**Ask.** Is noise reduced without losing contact detail, creating blotches, smearing motion, or making lighting lag behind scene changes?

**Moves.** Use geometry-aware filters such as SVGF or à-trous wavelets, propagate variance carefully, combine temporal accumulation with disocclusion rejection, and tune per-effect rather than globally.

**Verify.** Compare raw, denoised, and converged references; inspect thin geometry, moving lights, glossy reflections, contact shadows, temporal lag, and GPU cost.

**Adjacent.** Ray tracing (hardware ray queries), ReSTIR (DI / GI), temporal stability / flicker, blue noise / dithering.

### Specular aliasing

**Meaning.** High-frequency normals, roughness variation, reflections, or lighting produce sparkling pixels that temporal filtering struggles to stabilize.

**Use.** Metals, wet surfaces, normal maps, brushed materials, foliage specular, small geometry, and HDR highlights.

**Ask.** Does the surface sparkle or crawl because subpixel normal/roughness detail is not being filtered as a statistical material property?

**Moves.** Use roughness-aware mip filtering, normal variance techniques such as CLEAN/LEAN/Toksvig-style mapping, clamp extreme highlights, and validate texture compression and mip generation.

**Verify.** Inspect slow camera motion, metallic/rough sweeps, normal-map distance transitions, HDR sparkles, mip changes, and comparison with reference renders.

**Adjacent.** Normal mapping, mip mapping, image stability, glossy reflections.

### Mip mapping

**Meaning.** Prefiltered texture pyramid levels are sampled according to pixel footprint, reducing aliasing and memory bandwidth at distance.

**Use.** Almost all texture sampling, terrain, materials, UI atlases, virtual texturing, and performance optimization.

**Ask.** Are mip chains generated with correct color space, normal/roughness semantics, alpha coverage, and filtering for the data they represent?

**Moves.** Generate high-quality mips, preserve alpha coverage, use appropriate sRGB/linear conversion, tune bias by AA/upscaling method, and avoid applying color-texture assumptions to data maps.

**Verify.** Inspect distant shimmer, mip transitions, alpha-tested foliage thinning, normal-map roughness response, memory/bandwidth counters, and texture artifacts.

**Adjacent.** Anisotropic filtering, alpha to coverage, specular aliasing, virtual texturing.

### Anisotropic filtering

**Meaning.** Texture sampling accounts for elongated pixel footprints at oblique viewing angles, preserving detail that isotropic mip selection would blur.

**Use.** Ground planes, roads, walls, terrain, UI perspectives, and surfaces viewed at grazing angles.

**Ask.** Do oblique surfaces become muddy despite sufficient texture resolution and correct mip generation?

**Moves.** Enable appropriate anisotropic sample counts, balance bandwidth cost, tune quality settings, and validate interaction with virtual texturing and triplanar sampling.

**Verify.** Inspect roads/ground at grazing angles, texture readability, performance cost, texture bandwidth, mip transitions, and differences across quality presets.

**Adjacent.** Mip mapping, texel density, bandwidth-bound / fill-rate-bound, image stability.

### Temporal stability / flicker

**Meaning.** Temporal stability is the absence of frame-to-frame flicker or pulsing in geometry, lighting, shadows, volumetrics, materials, and post-processing.

**Use.** Vegetation, ray tracing denoisers, shadows, particles, thin lines, volumetrics, animated materials, and comfort-sensitive scenes.

**Ask.** Which input is changing discontinuously each frame: sampling pattern, LOD, lighting update, history confidence, sorting, or resource streaming?

**Moves.** Stabilize random seeds, hysteresis LOD transitions, accumulate or smooth updates, fix sorting/order dependence, and align material and lighting update rates.

**Verify.** Capture frame-difference videos in stress scenes, measure pixel variance under static input, inspect high-frequency regions, and compare across GPUs and quality modes.

**Adjacent.** Image stability, TAA (temporal anti-aliasing), hysteresis, blue noise / dithering.

### Blue noise / dithering

**Meaning.** Blue-noise distributed samples or ordered/unordered dithering turn banding and sampling error into less objectionable high-frequency noise.

**Use.** Stochastic ray tracing, volumetrics, soft shadows, alpha testing, color quantization, transparency, and temporal sampling.

**Ask.** Is sampling error distributed in a visually pleasant, spatially uniform way rather than correlated lines, bands, or crawling blobs?

**Moves.** Use blue-noise textures or carefully generated sequences, rotate/offset per frame without breaking temporal stability, dither before quantization, and avoid reusing identical seeds everywhere.

**Verify.** Inspect gradient banding, shadow/volume noise structure, convergence over frames, animated stability, compression sensitivity, and comparison with white noise or Bayer patterns.

**Adjacent.** Denoising (SVGF / a-trous), temporal stability / flicker, alpha testing vs alpha blending, importance sampling.

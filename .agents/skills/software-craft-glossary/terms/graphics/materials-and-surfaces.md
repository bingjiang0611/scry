# Graphics — Materials and surfaces

Concepts for describing how surfaces reflect, transmit, layer, age, and hold detail under real-time lighting and camera motion.

### BRDF

**Meaning.** A bidirectional reflectance distribution function describes how surface material scatters incoming light toward outgoing view directions.

**Use.** Material models, light integration, shader design, validation, and comparison with measured or reference materials.

**Ask.** Is the material response physically plausible across light direction, view direction, roughness, and grazing angles rather than tuned for one camera setup?

**Moves.** Choose diffuse and specular models deliberately, preserve energy conservation, validate parameter ranges, and fit artist controls to meaningful physical or stylized behavior.

**Verify.** Render light/view sweeps on spheres or planes, compare reference materials, inspect grazing-angle energy, and test under IBL and analytic lights.

**Adjacent.** GGX / microfacet model, Fresnel, PBR (physically based rendering), roughness / metalness workflow.

### GGX / microfacet model

**Meaning.** The GGX microfacet BRDF models surfaces as tiny oriented facets whose normal distribution creates realistic rough specular highlights.

**Use.** Metals, rough surfaces, glossy reflections, environment lighting, and most modern real-time material pipelines.

**Ask.** Do highlight shape, tail length, and roughness response match the intended material instead of collapsing to blurry blobs?

**Moves.** Use correct distribution, visibility, Fresnel, and importance-sampling terms; handle normal mapping consistently; and account for multi-scatter energy loss.

**Verify.** Compare roughness sweeps, highlight tails, grazing angles, IBL response, ray-traced references, and energy conservation.

**Adjacent.** BRDF, multi-scatter / energy compensation, Fresnel, glossy reflections.

### Multi-scatter / energy compensation

**Meaning.** Microfacet light that would scatter multiple times is approximated or compensated for so rough materials do not lose excessive energy.

**Use.** Rough metals, high-roughness dielectrics, environment lighting, and physically based material accuracy.

**Ask.** Do rough materials become implausibly dark compared with reference renders or measured responses?

**Moves.** Use multi-scatter BRDF approximations or energy-compensation tables, validate in both analytic and image-based lighting, and avoid hand-brightening individual materials as a workaround.

**Verify.** Compare single-scatter and compensated furnace tests, rough-metal luminance, albedo conservation, and path-traced references.

**Adjacent.** GGX / microfacet model, Fresnel, energy conservation, image-based lighting (IBL).

### Clear coat

**Meaning.** A smooth transparent dielectric layer sits above a base material, adding sharp reflections and specular highlights.

**Use.** Car paint, lacquer, polished wood, plastics, wet surfaces, phone screens, and layered materials.

**Ask.** Does the material show both base-surface detail and a distinct glossy top layer rather than simply becoming shinier overall?

**Moves.** Model coat normal, roughness, thickness or intensity, base-layer attenuation, and Fresnel separately; validate layering order and energy use.

**Verify.** Inspect highlight separation, grazing reflections, roughness variation, wet-looking artifacts, normal-map influence, and comparison with reference objects.

**Adjacent.** Material layering / blending, Fresnel, glossy reflections, wetness / puddles.

### Sheen

**Meaning.** A grazing-angle fabric-like retroreflective lobe approximates tiny fibers that brighten edges of soft materials.

**Use.** Cloth, velvet, upholstery, carpets, costumes, and soft stylized surfaces.

**Ask.** Do fabric edges catch light softly without looking metallic, wet, or universally rim-lit?

**Moves.** Tune sheen color, roughness, and intensity separately from base specular; use it only where fiber structure justifies it; and validate response under IBL.

**Verify.** Compare cloth references, inspect grazing versus frontal lighting, energy use, interaction with roughness, and behavior in shadowed regions.

**Adjacent.** BRDF, Fresnel, cloth simulation, PBR (physically based rendering).

### Anisotropy

**Meaning.** Surface reflection depends on direction because microscopic grooves or fibers align reflections more strongly along one axis.

**Use.** Brushed metal, hair, CDs, machined parts, fabric, wood grain, and stylized highlights.

**Ask.** Do highlights stretch in the correct surface direction and rotate correctly with UVs, tangents, and object motion?

**Moves.** Provide tangent direction or flow maps, integrate anisotropic BRDF terms, preserve correct tangent transforms, and tune roughness separately along axes.

**Verify.** Rotate test objects, inspect highlight elongation, mirrored UVs, normal-map interaction, temporal stability, and comparison with reference materials.

**Adjacent.** GGX / microfacet model, hair and fur strands, normal mapping, BRDF.

### Subsurface scattering (SSS)

**Meaning.** Light enters a surface, scatters inside, and exits nearby, softening shadows and transmitting color through thin regions.

**Use.** Skin, wax, leaves, marble, milk, ears, cartilage, candles, and dense organic materials.

**Ask.** Does the material transmit and soften light in thin or curved regions without looking uniformly emissive or plastic?

**Moves.** Use diffusion profiles, thickness maps, transmission terms, screen-space or texture-space diffusion, and scale-aware parameters tied to world units.

**Verify.** Inspect backlighting, shadow terminator softness, ears/fingers/leaves, scale correctness, temporal stability, performance, and reference comparisons.

**Adjacent.** Translucency / transmission, foliage translucency, physically based sun and sky intensity, PBR (physically based rendering).

### Translucency / transmission

**Meaning.** Materials transmit light through themselves, either diffusely as translucency or with refraction-like directional transmission.

**Use.** Leaves, paper, cloth, glass, plastics, liquids, thin shells, and backlit objects.

**Ask.** Does backlight visibly pass through thin parts while thick areas retain body and absorption?

**Moves.** Use thickness, absorption color, transmission roughness, correct alpha/refraction handling, and separate transmission from opacity where they mean different things.

**Verify.** Test backlighting, thickness variation, shadow response, colored absorption, sorting artifacts, energy plausibility, and temporal behavior.

**Adjacent.** Subsurface scattering (SSS), refraction, alpha testing vs alpha blending, foliage translucency.

### Thin-film interference

**Meaning.** Light reflecting from layered thin surfaces interferes, creating angle-dependent iridescent color shifts.

**Use.** Soap bubbles, oil slicks, beetle shells, oxidized metal, compact discs, pearls, and sci-fi coatings.

**Ask.** Do colors shift with view/light angle and film thickness rather than being a static rainbow texture?

**Moves.** Model thickness and index of refraction, use spectral or fitted RGB approximations, combine with base material and roughness, and expose artistic control without losing angular behavior.

**Verify.** Sweep view and light angles, inspect roughness blur, energy use, aliasing in high-frequency color variation, and comparison with physical references.

**Adjacent.** Fresnel, anisotropy, BRDF, material layering / blending.

### Fresnel

**Meaning.** Reflectance generally increases at grazing view angles according to the material's refractive or conductive response.

**Use.** Almost every specular material, especially water, glass, plastic, skin, coatings, and metals.

**Ask.** Do grazing angles become more reflective in a material-appropriate way, or is edge brightness manually painted and therefore inconsistent?

**Moves.** Use correct Fresnel terms for dielectrics and conductors, avoid double-applying artistic rim lights, and validate F0 values in the chosen material workflow.

**Verify.** Inspect rotating spheres and flat surfaces at glancing angles, compare measured material references, and check energy conservation under IBL.

**Adjacent.** BRDF, GGX / microfacet model, clear coat, roughness / metalness workflow.

### Roughness / metalness workflow

**Meaning.** Materials are parameterized primarily by base color, metalness, and roughness, separating dielectric and conductive reflectance behavior.

**Use.** PBR asset authoring, texture pipelines, material validation, scanning, and cross-engine interchange.

**Ask.** Are metalness values physically meaningful rather than used as a brightness or color-tinting cheat?

**Moves.** Keep albedo within plausible ranges, use metalness mostly binary except transitions, author roughness with real variation, and validate channels after compression.

**Verify.** Inspect metal/dielectric test assets, channel packing artifacts, roughness mip response, reference photographs, and consistency under different lighting.

**Adjacent.** PBR (physically based rendering), scanned / photogrammetry materials, asset compression (texture, mesh), mip mapping.

### Normal mapping

**Meaning.** Texture-encoded surface normals perturb shading detail without adding geometric complexity.

**Use.** Surface texture, skin pores, stone, fabric, bevel illusions, LOD preservation, and silhouette-independent detail.

**Ask.** Do normals respect tangent space, scale, handedness, and mip behavior, or do they invert, shimmer, or exaggerate depth incorrectly?

**Moves.** Bake with consistent tangent basis, use appropriate bit depth/compression, normalize correctly, derive mip normals carefully, and coordinate with geometric normals and parallax.

**Verify.** Inspect rotating lights, mirrored UVs, compression artifacts, aliasing at distance, seam continuity, and comparison against geometry or scanned references.

**Adjacent.** Detail maps, beveled edges / edge wear, mip mapping, parallax occlusion mapping (POM).

### Parallax occlusion mapping (POM)

**Meaning.** Height data is ray-marched in texture space to fake surface relief and self-occlusion without changing mesh geometry.

**Use.** Stone, bricks, ground detail, walls, close-up props, and high-detail surfaces on simple meshes.

**Ask.** Does relief hold up at oblique angles and silhouettes enough to justify cost and shimmering?

**Moves.** Author clean height maps, scale depth conservatively, adapt sample count by angle/quality, combine with normal maps, and fade or simplify before artifacts dominate.

**Verify.** Inspect grazing angles, intersections, tiling, temporal stability, shader cost, mip behavior, and close-up A/B captures.

**Adjacent.** Normal mapping, displacement / tessellation, silhouette detail, detail maps.

### Displacement / tessellation

**Meaning.** Geometry is subdivided and displaced using height data, producing real silhouette and parallax detail.

**Use.** Terrain, close-up stone, snow, deformation, cinematic geometry, and high-end material detail.

**Ask.** Is the camera close enough for true silhouette detail to matter more than the added tessellation, memory, and cracking cost?

**Moves.** Use adaptive tessellation, watertight displacement, correct tangent/normal updates, LOD control, and careful interaction with skinning or instancing.

**Verify.** Inspect cracks at UV seams, silhouettes, temporal shimmer, performance scaling, collision mismatch, and behavior across LOD transitions.

**Adjacent.** Parallax occlusion mapping (POM), virtualized geometry / meshlets, silhouette detail, LOD (level of detail).

### Detail maps

**Meaning.** High-frequency secondary textures add close-range surface detail without enlarging base material textures.

**Use.** Skin pores, fabric weave, metal grain, concrete, large terrain materials, and reusable material libraries.

**Ask.** Does detail appear only at close range and fade cleanly before causing shimmer or repetitive noise?

**Moves.** Tile detail independently, blend normals/roughness/albedo appropriately, control distance fade, use correct mip filtering, and avoid breaking macro variation.

**Verify.** Inspect close/medium/far transitions, mip shimmer, repetition, compression artifacts, memory cost, and behavior on curved or scaled objects.

**Adjacent.** Texture bombing / anti-tiling, texel density, normal mapping, mip mapping.

### Triplanar mapping

**Meaning.** Textures are projected along three world axes and blended by surface normal, avoiding UV seams or stretching on arbitrary geometry.

**Use.** Terrain, rocks, cliffs, procedural geometry, caves, blended objects, and meshes without good UVs.

**Ask.** Is triplanar projection worth its extra texture samples, and do transitions avoid visible softness or projection mismatch?

**Moves.** Use world or object space deliberately, sharpen normal-based blending, scale by world units, integrate variation, and optimize sample count or material complexity.

**Verify.** Inspect steep/flat transitions, moving objects, scale consistency, seams, performance, mip behavior, and blending with UV-mapped assets.

**Adjacent.** Terrain blending (objects into ground), texture bombing / anti-tiling, detail maps, material layering / blending.

### Texture bombing / anti-tiling

**Meaning.** Texture samples are scattered, rotated, or varied across the surface to break visible repetition in tiled materials.

**Use.** Terrain, foliage ground cover, large walls, noise-driven materials, and repeated natural surfaces.

**Ask.** Can players detect a repeating tile grid or directional texture pattern at gameplay distances?

**Moves.** Use stochastic tiling, hex/grid bombing, rotation and scale jitter, macro variation, distance-dependent blending, and preserve continuity where physical pattern repetition is intentional.

**Verify.** Inspect large flat surfaces at multiple distances, look for grid artifacts and seams, measure added samples/bandwidth, and compare A/B captures.

**Adjacent.** Detail maps, triplanar mapping, procedural scattering, temporal stability / flicker.

### Decals

**Meaning.** Localized textures or materials are projected onto surfaces to add damage, dirt, markings, or storytelling without editing the base mesh.

**Use.** Bullet marks, cracks, signs, blood, moss, road markings, level dressing, and localized variation.

**Ask.** Do decals conform to geometry and lighting correctly without z-fighting, stretching, popping, or excessive overdraw?

**Moves.** Use deferred or mesh decals as appropriate, control projection angles and normal blending, group/fade by distance, manage lifetime, and respect material response.

**Verify.** Inspect curved geometry, intersections, moving objects, LOD transitions, memory/draw cost, overdraw, and behavior under dynamic lighting.

**Adjacent.** Weathering / wear masks, leaf litter, overdraw, material layering / blending.

### Weathering / wear masks

**Meaning.** Masks encode where surfaces are scratched, rusted, eroded, dirty, polished, or otherwise changed by use and exposure.

**Use.** Props, weapons, vehicles, architecture, player equipment, environmental storytelling, and material variation.

**Ask.** Does wear appear where handling, exposure, water flow, or collision would plausibly cause it rather than as uniform noise?

**Moves.** Combine curvature, cavity, AO, direction, height, object use, and authored masks; preserve scale-aware edge wear; and expose gameplay or narrative control where needed.

**Verify.** Inspect corners, crevices, touch points, runoff direction, repetitive patterns, material response changes, and consistency across LODs.

**Adjacent.** Beveled edges / edge wear, decals, environmental storytelling, material layering / blending.

### Wetness / puddles

**Meaning.** Surfaces darken, become glossier, and may accumulate reflective water films or discrete puddles in response to rain or exposure.

**Use.** Weather systems, streets, foliage, terrain, gameplay state, and mood changes.

**Ask.** Does wetness follow exposure and accumulation physically enough, or does every surface become uniformly shiny plastic?

**Moves.** Modulate albedo, roughness, normal response, and reflection strength; accumulate in low areas or exposure masks; animate drying; and coordinate with rain effects.

**Verify.** Inspect before/during/after rain transitions, puddle placement, reflections, slipping gameplay consistency, performance, and material-specific response.

**Adjacent.** Rain / rain streaks / splashes, shoreline wetness, glossy reflections, material layering / blending.

### Snow / dust accumulation

**Meaning.** Snow, sand, dust, or debris collects on upward-facing, sheltered, or contact surfaces and changes material response.

**Use.** Seasonal environments, weathering, abandoned spaces, traversal feedback, vehicles, and dynamic weather.

**Ask.** Does accumulation respect surface orientation, exposure, movement, and thickness instead of appearing as a flat white or brown overlay?

**Moves.** Use world-up masks, occlusion/shelter factors, displacement or tessellation where needed, blend normals/roughness, and clear accumulation through interaction or motion.

**Verify.** Inspect object motion, vertical faces, crevices, footprints, LOD transitions, temporal changes, memory/shader cost, and reference comparisons.

**Adjacent.** Weathering / wear masks, displacement / tessellation, decals, terrain blending (objects into ground).

### Texel density

**Meaning.** Texture resolution per world-space surface area determines whether assets have consistent detail at the same camera distance.

**Use.** Environment art, modular kits, material authoring, memory budgeting, LOD design, and visual consistency review.

**Ask.** Do neighboring surfaces suddenly change sharpness because their UV scale or texture allocation differs?

**Moves.** Set target texel densities by asset class and camera distance, normalize UVs, allocate texture memory intentionally, and account for important hero surfaces separately.

**Verify.** Visualize texel density, inspect seams and adjacent assets, measure texture memory, compare mip transitions, and check readability at intended gameplay distance.

**Adjacent.** Detail maps, mip mapping, virtual texturing, visual consistency.

### Virtual texturing

**Meaning.** Large texture sets are divided into pages streamed into GPU memory only where visible, allowing high apparent texture density within fixed memory budgets.

**Use.** Large terrains, detailed worlds, scanned assets, dense texture libraries, and memory-constrained high-resolution rendering.

**Ask.** Does the feedback system keep required pages resident before they become visible without causing IO hitches or blurry pop-in?

**Moves.** Analyze visibility/feedback passes, prioritize pages by screen error, budget IO/decode, handle mip fallback, and integrate with compression and streaming.

**Verify.** Test fast camera movement, low-memory modes, disk speed variation, page-thrashing, pop-in, residency metrics, and frame-time hitches.

**Adjacent.** Asset and world streaming, asset compression (texture, mesh), texel density, mip mapping.

### Scanned / photogrammetry materials

**Meaning.** Real-world surfaces or objects are captured through photography or scanning and processed into geometry, albedo, normal, roughness, and other material channels.

**Use.** Realistic environments, props, terrain surfaces, reference-driven assets, and rapid production of complex natural detail.

**Ask.** Has baked lighting, shadows, specular response, and color cast been removed enough that the asset reacts correctly to new lighting?

**Moves.** Capture controlled references, cross-polarize where appropriate, de-light albedo carefully, calibrate scale and color, generate clean mips, and validate roughness/normal channels separately.

**Verify.** Compare the asset with source photographs under matched lighting, inspect shadow residue, seam tiling, mip artifacts, memory cost, and lighting portability.

**Adjacent.** Reference matching (photo targets), texel density, roughness / metalness workflow, virtual texturing.

### Material layering / blending

**Meaning.** Multiple material layers are combined through masks, height, vertex data, wetness, wear, or procedural rules to create complex surfaces.

**Use.** Terrain, damaged props, painted metal, cloth/leather combinations, snow/dirt accumulation, and modular asset variation.

**Ask.** Are layer boundaries physically motivated and shader cost bounded, or do endless layers multiply texture samples for marginal visual gain?

**Moves.** Combine shared samplers, pack masks, define clear ordering and energy behavior, use height-aware blending where appropriate, and budget layers by platform.

**Verify.** Inspect transitions, mask resolution, shader cost, memory use, mip behavior, wet/wear interaction, and consistency across LODs.

**Adjacent.** Weathering / wear masks, terrain blending (objects into ground), triplanar mapping, shader permutations.

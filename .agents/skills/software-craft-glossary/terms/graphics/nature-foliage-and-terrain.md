# Graphics — Nature, foliage, and terrain

Concepts for vegetation, terrain integration, and natural distribution that make outdoor spaces feel grown, lit, and eroded rather than manually placed.

### Foliage translucency

**Meaning.** Leaves and thin plant materials transmit and scatter backlight instead of behaving like opaque cardboard.

**Use.** Trees, grass, bushes, crops, forests, gardens, backlit canopies, and sunlight readability.

**Ask.** Do leaves brighten softly and retain color variation when lit from behind without becoming emissive or washed out?

**Moves.** Use translucency or subsurface approximations, thickness maps, two-sided shading, correct shadow response, and scale transmission by world thickness.

**Verify.** Inspect backlighting, shadowed interiors, color saturation, alpha artifacts, time-of-day consistency, frame cost, and comparison with photographic references.

**Adjacent.** Subsurface scattering (SSS), translucency / transmission, alpha testing vs alpha blending, physically based sun and sky intensity.

### Wind animation (trunk, branch, leaf)

**Meaning.** Wind moves vegetation hierarchically: low-frequency trunk sway, delayed branch motion, and higher-frequency leaf flutter combine into coherent plant response.

**Use.** Trees, grass, shrubs, storms, ambient life, weather mood, and environmental motion.

**Ask.** Does wind propagate through the plant structure naturally instead of moving every vertex uniformly or independently?

**Moves.** Combine trunk, branch, and leaf frequency bands, use gust fields and directional variation, scale amplitude by species/LOD, and synchronize broad motion with weather audio.

**Verify.** Inspect gust coherence, repetition, deformation artifacts, vertex cost, LOD transitions, storm/calm range, audio synchronization, and temporal stability.

**Adjacent.** Procedural animation, ambience beds, cloth simulation, temporal stability / flicker.

### Grass blades

**Meaning.** Ground cover is represented by individual blades, cards, clusters, or procedural geometry that respond to light, wind, camera distance, and interaction.

**Use.** Meadows, lawns, fields, roadsides, traversal feedback, ground detail, and natural environments.

**Ask.** Does grass preserve density, silhouette, color integration, and motion without excessive overdraw or visible repetition?

**Moves.** Use clustered blades or cards, LOD/culling, terrain color matching, wind variation, interaction bending, careful alpha control, and distance fade.

**Verify.** Inspect close/mid/far transitions, temporal shimmer, collision response, overdraw, memory, frame time, and color continuity with terrain.

**Adjacent.** Procedural scattering, wind animation (trunk, branch, leaf), alpha to coverage, terrain blending (objects into ground).

### Procedural scattering

**Meaning.** Rules distribute plants, rocks, debris, or props across terrain using density, slope, biome, noise, spacing, and gameplay constraints.

**Use.** Forests, grass, rocks, ruins, resource placement, ambient detail, and large-world content production.

**Ask.** Does placement feel naturally clustered and context-aware while preserving traversal, sightlines, collision, and gameplay-critical spaces?

**Moves.** Use density masks, slope/height/curvature rules, deterministic seeds, spacing constraints, exclusion volumes, streaming-aware persistence, and manual override paths.

**Verify.** Inspect repetition, collision blockage, navigation effects, streaming determinism, performance, editor iteration time, and statistical distribution across regenerated seeds.

**Adjacent.** Biome / ecotope rules, determinism, points of interest density, grass blades.

### Biome / ecotope rules

**Meaning.** Environmental rules determine which species, materials, terrain features, and effects coexist based on climate, moisture, elevation, soil, and succession.

**Use.** Open worlds, procedural generation, environmental realism, resource distribution, and visual variety.

**Ask.** Do plants and materials appear in ecologically plausible combinations rather than random variety that ignores local conditions?

**Moves.** Define environmental gradients, transition zones, rarity, succession layers, local variation, and authored exceptions for landmarks or narrative needs.

**Verify.** Review generated maps for plausibility, diversity, repetition, navigation readability, transition quality, performance, and consistency with environmental storytelling.

**Adjacent.** Procedural scattering, erosion / hydrology, ambient life, systemic design.

### Tree growth models (space colonization, L-systems)

**Meaning.** Procedural trees are generated through growth rules such as space colonization or L-system rewriting, producing species-like branching structure.

**Use.** Forest generation, species variety, stylized vegetation, growth simulation, authoring tools, and environmental storytelling.

**Ask.** Do branching angle, density, thickness, and silhouette read as the intended species and growth conditions rather than generic random fractals?

**Moves.** Parameterize branching, tropism, competition, pruning, and leaf distribution; use deterministic seeds; validate LOD generation; and expose artist-editable species presets.

**Verify.** Compare silhouettes with botanical references, inspect collision and LOD consistency, measure generation time/memory, and test repeated seeds for determinism.

**Adjacent.** Procedural scattering, wind animation (trunk, branch, leaf), determinism, silhouette detail.

### Leaf litter

**Meaning.** Fallen leaves, needles, petals, and small debris accumulate on the ground, reinforcing season, species, weather, and neglect.

**Use.** Forest floors, autumn scenes, abandoned areas, gardens, ground detail, and environmental storytelling.

**Ask.** Does litter gather where wind, canopy cover, drainage, or neglect would deposit it instead of appearing as uniform noise?

**Moves.** Use decals, scattered cards, terrain material masks, canopy/exposure rules, color variation, and sparse interactive pieces rather than simulating every object.

**Verify.** Inspect density under trees, repetition, terrain blending, temporal shimmer, overdraw, collision cost, visual scale, and seasonal consistency.

**Adjacent.** Decals, procedural scattering, terrain blending (objects into ground), environmental storytelling.

### Terrain blending (objects into ground)

**Meaning.** Objects visually blend into terrain through material projection, geometry intersection treatment, decals, or height/weight maps so they do not look pasted onto the surface.

**Use.** Rocks, roots, buildings, props, roads, cliffs, tree bases, and modular environment assembly.

**Ask.** Do intersections hide hard seams and material mismatches without making objects sink unnaturally or losing contact shadow information?

**Moves.** Use terrain-aware material blending, triplanar projection, mesh conforming, dirt/moss masks, contact shadows, decals, and artist-controlled blend widths.

**Verify.** Inspect seams from close and far distances, slopes, moving objects, LOD transitions, lighting consistency, shader cost, and collision versus visual mismatch.

**Adjacent.** Triplanar mapping, material layering / blending, decals, ambient occlusion (SSAO / GTAO / RTAO).

### Erosion / hydrology

**Meaning.** Water flow, sediment transport, weathering, and drainage shape terrain features such as valleys, channels, deposits, and exposed rock.

**Use.** Heightfield generation, terrain realism, rivers, coastlines, worldbuilding, procedural maps, and environmental history.

**Ask.** Do ridges, valleys, sediment, and drainage patterns imply coherent water flow rather than arbitrary noise?

**Moves.** Simulate or approximate hydraulic/thermal erosion, use drainage-aware masks, expose iteration controls, preserve gameplay-critical landforms, and combine procedural results with authored landmarks.

**Verify.** Inspect flow continuity, sediment placement, slope plausibility, river/valley alignment, generation determinism, iteration cost, and comparison with real terrain references.

**Adjacent.** Biome / ecotope rules, FFT ocean, terrain blending (objects into ground), systemic design.

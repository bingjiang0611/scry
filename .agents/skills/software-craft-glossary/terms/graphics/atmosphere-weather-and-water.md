# Graphics — Atmosphere, weather, and water

Concepts for rendering air, weather, and water as participating physical media rather than isolated visual effects.

### Physically based sky / atmospheric scattering

**Meaning.** Sky color and sun visibility are modeled from atmospheric absorption and scattering rather than painted gradients alone.

**Use.** Day-night cycles, open worlds, flight, weather transitions, HDR lighting, and believable outdoor exposure.

**Ask.** Do sun elevation, haze, horizon color, and sky luminance change coherently with the same atmosphere parameters?

**Moves.** Use Rayleigh/Mie scattering approximations or precomputed sky tables, align sun intensity and exposure, integrate aerial perspective, and document artistic deviations.

**Verify.** Compare dawn, noon, sunset, overcast, and high-altitude references; inspect horizon seams, HDR ranges, sun disk behavior, and IBL consistency.

**Adjacent.** Physically based sun and sky intensity, aerial perspective, image-based lighting (IBL), HDR rendering.

### Aerial perspective

**Meaning.** Distant objects shift color, contrast, and brightness because light is scattered and absorbed by air between them and the viewer.

**Use.** Landscape depth, mountains, cities, flight, foggy scenes, and readability of large-scale environments.

**Ask.** Does distance reduce contrast and shift color consistently without making important landmarks unreadable or flat?

**Moves.** Couple atmospheric scattering with depth/height fog, preserve artist-controlled visibility distances, tune sky interaction, and avoid double fogging transparent effects.

**Verify.** Inspect depth gradients, weather/time variation, high-contrast objects, gameplay visibility ranges, performance, and comparison with photographs.

**Adjacent.** Physically based sky / atmospheric scattering, height fog, participating media, weenies / landmarks (navigation magnets).

### Volumetric fog / froxels

**Meaning.** Fog density, lighting, and scattering are represented through view-space volume cells, often called froxels, rather than only as a final depth blend.

**Use.** Local fog volumes, light shafts, smoke-filled scenes, searchlights, interiors, and atmospheric depth.

**Ask.** Does fog respond spatially to lights and density variation, or is it a uniform screen overlay with no volume structure?

**Moves.** Use frustum-aligned voxel accumulation, noise or volume textures, shadowed light contribution, temporal reprojection, and careful resolution/depth slicing.

**Verify.** Inspect aliasing, flicker, light leakage, camera-motion stability, density boundaries, transparent interaction, GPU cost, and low-resolution artifacts.

**Adjacent.** God rays / light shafts, participating media, temporal stability / flicker, height fog.

### God rays / light shafts

**Meaning.** Visible beams appear when strong light scatters through participating media and is partially occluded by geometry or clouds.

**Use.** Forest canopies, windows, dusty interiors, searchlights, storms, divine moments, and directional mood lighting.

**Ask.** Are shafts tied to actual light direction, occlusion, and airborne media rather than a generic radial screen effect?

**Moves.** Combine shadowed volumetrics, occlusion masks, light cookies, noise, and restrained intensity; avoid screen-space rays that ignore camera orientation or blockage.

**Verify.** Test camera motion, occluder movement, exposure changes, thin geometry, flicker, overbright HDR input, and comparison with photographic references.

**Adjacent.** Volumetric fog / froxels, shadow maps, bloom / glare, participating media.

### Volumetric clouds

**Meaning.** Clouds are rendered as density fields with scattering, absorption, lighting, and sometimes motion rather than flat skybox images.

**Use.** Open skies, flight, weather systems, large-scale mood, sunsets, and dynamic storms.

**Ask.** Do clouds have internal depth, self-shadowing, silver lining, and motion consistent with their distance and lighting?

**Moves.** Layer noise/weather maps, march limited steps with LOD, model multiple scattering approximately, animate coverage/wind, and integrate with atmosphere and time of day.

**Verify.** Inspect edge artifacts, noise, temporal stability, lighting at sunset/night, horizon blending, performance, and behavior from ground and air.

**Adjacent.** Participating media, physically based sky / atmospheric scattering, volumetric fog / froxels, dynamic resolution / upscaling.

### Participating media

**Meaning.** Media such as air, fog, smoke, dust, or water participates in light transport through absorption, emission, and scattering.

**Use.** Volumetrics, underwater rendering, clouds, smoke, dust, fire, shafts, and atmospheric depth.

**Ask.** Are extinction, scattering directionality, density, and lighting integrated consistently, or are separate effects contradicting one another?

**Moves.** Choose phase functions and density scales deliberately, account for shadowing and multiple scattering approximately, control step count, and unify fog/cloud/smoke inputs where possible.

**Verify.** Inspect reference matches, density scaling, light response, noise, aliasing, transparent interactions, performance, and temporal accumulation behavior.

**Adjacent.** Volumetric fog / froxels, underwater scattering / absorption, volumetric clouds, importance sampling.

### Height fog

**Meaning.** Fog density varies with world height, creating ground mist, valley fog, or clearer air above a layer.

**Use.** Lowlands, swamps, mornings, mountains, interiors with floor haze, and large-scale atmosphere.

**Ask.** Does fog density transition naturally with altitude and camera position rather than popping when crossing a plane?

**Moves.** Use smooth exponential height falloff, combine distance fog carefully, tune density in world units, and handle camera inside/outside the layer correctly.

**Verify.** Test vertical movement, flying, terrain valleys, transitions at boundaries, underwater/sky interactions, and readability at gameplay distances.

**Adjacent.** Aerial perspective, volumetric fog / froxels, participating media, terrain blending (objects into ground).

### Rain / rain streaks / splashes

**Meaning.** Rain is conveyed through falling drops, camera-space streaks, impacts, splashes, surface response, sound, and atmospheric density as a coordinated system.

**Use.** Weather, mood, stealth readability, environmental feedback, and material-state changes.

**Ask.** Does rain feel present in world space and on surfaces without overwhelming visibility, performance, or readability?

**Moves.** Layer world particles, camera streaks, splash sprites/meshes, wetness response, sound variation, wind direction, and density scaling by intensity.

**Verify.** Inspect motion blur interaction, indoor leakage, collision correctness, particle overdraw, temporal shimmer, audio sync, and low-end performance.

**Adjacent.** Wetness / puddles, randomized variation (pitch, volume), overdraw, participating media.

### FFT ocean

**Meaning.** Ocean surfaces are synthesized from inverse fast Fourier transforms of wave spectra, producing statistically realistic traveling waves.

**Use.** Large seas, ships, coastlines, open-water traversal, and high-end water rendering.

**Ask.** Do wave height, normals, displacement, foam, and object buoyancy derive from compatible water motion rather than unrelated effects?

**Moves.** Simulate multiple spectral cascades, tile carefully, synchronize CPU buoyancy queries, derive displacement/normals/foam consistently, and blend nearshore behavior separately.

**Verify.** Inspect repetition, scale, wave direction, crest detail, buoyancy alignment, LOD transitions, temporal stability, and cost across quality modes.

**Adjacent.** Foam / whitecaps, refraction, underwater scattering / absorption, displacement / tessellation.

### Foam / whitecaps

**Meaning.** Aerated water appears where waves break, objects disturb the surface, or shorelines create turbulent contact.

**Use.** Oceans, rivers, waterfalls, boats, shoreline interaction, storms, and readability of violent water.

**Ask.** Does foam form where wave slope, height, speed, or contact justifies it, and does it dissipate instead of becoming static white paint?

**Moves.** Drive masks from wave Jacobian/height, wakes, shoreline depth, impact velocity, and flow; animate erosion/dissipation; and control texture tiling.

**Verify.** Inspect crest timing, boat wakes, shoreline pulsing, repetition, brightness integration, aliasing, and visual agreement with reference footage.

**Adjacent.** FFT ocean, shoreline wetness, decals, temporal stability / flicker.

### Shoreline wetness

**Meaning.** Ground near water appears darkened, glossier, or saturated according to recent water contact, waves, and drainage.

**Use.** Beaches, riverbanks, puddles, rocks, boat ramps, caves, and dynamic water interaction.

**Ask.** Does wetness follow waterline, wave reach, porosity, and drying time rather than forming a permanent uniform stripe?

**Moves.** Use depth/distance-to-water masks, wave height history, material-specific roughness/albedo response, fading over time, and texture or decal detail sparingly.

**Verify.** Inspect wave-motion synchronization, drying transitions, slope behavior, material roughness, repetition, and interaction with puddles or foam.

**Adjacent.** Wetness / puddles, foam / whitecaps, material layering / blending, terrain blending (objects into ground).

### Underwater scattering / absorption

**Meaning.** Water absorbs and scatters light with depth and distance, shifting color, reducing contrast, and creating volumetric underwater illumination.

**Use.** Swimming, underwater cameras, rivers, oceans, flooded interiors, and caustic or god-ray integration.

**Ask.** Do color loss, visibility range, light shafts, and surface transitions feel like the same body of water from above and below?

**Moves.** Model wavelength-dependent absorption, scattering phase/fog, surface transmission, particulate density, caustic lighting, and post-process transitions carefully.

**Verify.** Test descent depth, looking up/down, muddy versus clear water, surface crossing, colored lights, reference comparisons, and performance.

**Adjacent.** Participating media, refraction, caustics, physically based sky / atmospheric scattering.

### Refraction

**Meaning.** Light bends when passing between media with different refractive indices, distorting what is seen through water, glass, or transparent objects.

**Use.** Glass, water surfaces, lenses, ice, transparent props, heat effects as a related distortion analogue, and underwater viewing.

**Ask.** Does distortion depend on normal, thickness, and index of refraction rather than arbitrary noise that makes thickness physically meaningless?

**Moves.** Use physically plausible IOR values, account for thickness and roughness, handle multiple refractions approximately, control chromatic dispersion, and resolve transparency sorting.

**Verify.** Inspect object edges through water/glass, thickness variation, motion stability, sorting artifacts, energy loss, performance, and comparison with references.

**Adjacent.** Translucency / transmission, alpha testing vs alpha blending, order-independent transparency, underwater scattering / absorption.

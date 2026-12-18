# Graphics — Camera, color, and post-processing

Concepts for transforming HDR scene light into a stable, intentional image with camera-like behavior rather than a pile of unrelated effects.

### Tone mapping (ACES / AgX)

**Meaning.** Tone mapping compresses HDR scene values into displayable range while shaping highlight rolloff, contrast, saturation, and hue behavior.

**Use.** HDR rendering, cinematic look, exposure control, material validation, and consistent output across SDR/HDR targets.

**Ask.** Do bright lights and saturated colors roll off gracefully, or do they clip, shift hue, or wash out unpredictably?

**Moves.** Choose one display transform intentionally, apply grading in the correct space, validate LUT interaction, test extreme HDR input, and avoid stacking multiple implicit tone maps.

**Verify.** Compare color charts, skin tones, saturated lights, sun exposure, dark detail, and output on SDR/HDR displays using A/B captures.

**Adjacent.** HDR rendering, exposure / eye adaptation, color grading / LUT, linear color space.

### Exposure / eye adaptation

**Meaning.** Exposure scales scene luminance before tone mapping; adaptation changes exposure over time in response to scene brightness.

**Use.** Indoor/outdoor transitions, flashlights, explosions, day-night cycles, HDR display output, and photographic camera simulation.

**Ask.** Does adaptation preserve intentional visibility and drama, or does it pump, lag, or make scenes unexpectedly too bright or dark?

**Moves.** Use metering regions or histograms, tune adaptation speed and range, support manual exposure for controlled shots, and expose debug visualization.

**Verify.** Test doorways, sudden flashes, dark-to-bright transitions, camera cuts, gameplay readability, HDR histogram behavior, and frame-to-frame pumping.

**Adjacent.** Tone mapping (ACES / AgX), physically based sun and sky intensity, HDR rendering, bloom / glare.

### Color grading / LUT

**Meaning.** Color grading adjusts the image intentionally, often through a lookup table that maps input colors to a desired output palette.

**Use.** Art direction, mood, cinematic sequences, consistency across scenes, accessibility tuning, and final image polish.

**Ask.** Is grading reinforcing the intended palette without destroying material separation, skin tones, dark detail, or UI readability?

**Moves.** Grade after lighting is coherent, use color-managed LUTs, keep multiple grading operations ordered explicitly, validate extreme inputs, and separate accessibility options from art direction.

**Verify.** Inspect neutral ramps, saturated primaries, skin tones, dark shadows, UI/HUD colors, screenshots across displays, and before/after captures.

**Adjacent.** Tone mapping (ACES / AgX), white balance, linear color space, visual hierarchy.

### White balance

**Meaning.** White balance compensates for illuminant color so neutral surfaces appear neutral or intentionally warm/cool under the scene's lighting.

**Use.** Photographic realism, indoor/outdoor transitions, mixed lighting, cinematic color control, and material evaluation.

**Ask.** Are neutrals shifted because of physical illumination, camera white balance, or accidental double grading?

**Moves.** Set white balance in color-managed space, coordinate it with light color and grading, use references for neutrals, and avoid using it to hide incorrect light intensities.

**Verify.** Inspect gray charts, skin tones, white cloth, mixed daylight/tungsten scenes, and consistency across cameras or levels.

**Adjacent.** Color grading / LUT, tone mapping (ACES / AgX), reference matching (photo targets), physically based sun and sky intensity.

### Physical camera (aperture, shutter, ISO)

**Meaning.** Camera parameters model exposure, depth of field, motion blur, and sensitivity in photographic terms.

**Use.** Cinematics, reference matching, realistic exposure, camera tools, virtual photography, and art direction communication.

**Ask.** Do aperture, shutter speed, ISO, focal length, and exposure interact consistently instead of each effect being tuned independently?

**Moves.** Map physical units to renderer exposure and post effects, validate motion blur and depth of field against shutter/aperture, and expose simplified controls where physical literacy is not required.

**Verify.** Compare reference photographs, exposure triangles, blur amounts at known motion/depth, noise behavior, and consistency across cutscene cameras.

**Adjacent.** Exposure / eye adaptation, depth of field / bokeh, motion blur, film grain / sensor noise.

### Depth of field / bokeh

**Meaning.** Objects outside the focal depth blur according to lens aperture and focus distance, with bokeh describing the shape and quality of blurred highlights.

**Use.** Cinematics, portraits, aiming focus, dioramas, photographic mood, and guiding attention.

**Ask.** Does blur support focus without hiding gameplay-critical information or producing distracting artifacts at foreground/background boundaries?

**Moves.** Use physically motivated circle-of-confusion scaling, high-quality gather/scatter methods, handle alpha and transparency carefully, and tie aperture to exposure when physical camera behavior matters.

**Verify.** Inspect foreground halos, edge leaks, bokeh shape, temporal stability, performance, interaction with TAA/upscaling, and gameplay readability.

**Adjacent.** Physical camera (aperture, shutter, ISO), bloom / glare, motion blur, visual hierarchy.

### Motion blur

**Meaning.** Movement during the camera or object shutter interval is integrated into a streaked or blurred image.

**Use.** Cinematic motion, fast action, perceived smoothness at lower frame rates, camera effects, and vehicle speed.

**Ask.** Does blur reinforce motion direction and shutter feel without smearing input feedback, thin geometry, or UI readability?

**Moves.** Use accurate motion vectors, separate camera and object blur, respect shutter angle, handle disocclusion and transparency, and provide intensity/off settings.

**Verify.** Test fast rotation, strafing, projectiles, camera cuts, low/high frame rates, disocclusion artifacts, and interaction with TAA and upscaling.

**Adjacent.** Motion vectors, physical camera (aperture, shutter, ISO), frame pacing, disocclusion.

### Bloom / glare

**Meaning.** Bright highlights bleed into surrounding pixels because of lens, eye, or sensor behavior; glare describes stronger directional or shaped scattering.

**Use.** Emissive lights, explosions, sun, wet reflections, cinematic intensity, and readability of very bright sources.

**Ask.** Is bloom proportional to scene luminance and exposure, or is it a constant blur that makes ordinary surfaces glow?

**Moves.** Threshold in HDR before tone mapping, use physically plausible kernels and energy behavior, control streaks separately, and validate exposure adaptation interaction.

**Verify.** Inspect small bright lights, large emissive surfaces, dark scenes, highlight clipping, performance, resolution scaling, and temporal shimmer.

**Adjacent.** HDR rendering, emissive surfaces, exposure / eye adaptation, lens flare.

### Lens flare

**Meaning.** Bright light interacting with lens elements creates ghosts, streaks, rings, or veiling artifacts inside the image.

**Use.** Cinematic realism, strong lights, sci-fi or stylized imagery, vehicle headlights, and dramatic composition.

**Ask.** Does flare behavior correspond to light position and occlusion, or is it decorative noise that appears even when physically implausible?

**Moves.** Drive flares from actual bright sources and view angles, control occlusion, use restrained element placement/intensity, and separate artistic lens effects from bloom.

**Verify.** Test lights entering/leaving frame, occlusion behind geometry, camera rotation, exposure changes, HDR input, and distraction during gameplay.

**Adjacent.** Bloom / glare, physical camera (aperture, shutter, ISO), HDR rendering, depth of field / bokeh.

### Chromatic aberration

**Meaning.** Different wavelengths focus or magnify slightly differently, creating color fringing that grows toward lens edges or high-contrast transitions.

**Use.** Lens realism, stylized distortion, underwater/altered states, horror effects, and edge-of-frame camera character.

**Ask.** Is the effect subtle enough to read as lens behavior rather than color noise that damages readability and comfort?

**Moves.** Keep intensity low, scale radially or physically, avoid applying it to UI, use quality-corrected sampling, and disable or reduce it for accessibility-sensitive players.

**Verify.** Inspect text, thin geometry, high-contrast edges, screen center versus edge, motion sickness reports, and interaction with sharpening/upscaling.

**Adjacent.** Lens distortion, film grain / sensor noise, image stability, readable text at distance (legibility).

### Vignetting

**Meaning.** Image brightness falls toward the edges because of lens behavior or deliberate compositional darkening.

**Use.** Photographic character, focus guidance, horror/tension, vignette-like stylization, and framing.

**Ask.** Is vignetting subtle and stable enough to guide attention without hiding HUD elements or making edges unreadable?

**Moves.** Use restrained radial falloff, keep it independent from lighting logic, respect UI/HUD readability, and expose intensity or accessibility settings when needed.

**Verify.** Inspect bright/dark scenes, edge UI, gameplay visibility, resolution/aspect variation, color shifts, and player comfort.

**Adjacent.** Lens distortion, visual hierarchy, safe area / overscan, color grading / LUT.

### Film grain / sensor noise

**Meaning.** High-frequency random variation simulates film grain or camera sensor noise, often increasing in low light or high ISO.

**Use.** Photographic texture, horror, archival footage, low-light scenes, stylization, and hiding banding.

**Ask.** Does grain respond to exposure and style without creating motion sickness, compression artifacts, or false detail?

**Moves.** Apply luminance-dependent noise after appropriate color operations, keep amplitude restrained, animate coherently, respect UI, and consider grain as an alternative to dithering only where stylistically intended.

**Verify.** Inspect dark scenes, bright scenes, moving camera, compression/video capture, readability, accessibility feedback, and temporal behavior.

**Adjacent.** Physical camera (aperture, shutter, ISO), blue noise / dithering, tone mapping (ACES / AgX), temporal stability / flicker.

### Lens distortion

**Meaning.** Lens geometry bends straight lines near image edges, producing barrel, pincushion, or mustache distortion.

**Use.** Camera realism, wide-angle lenses, security footage, VR-like effects, stylization, and matching real camera plates.

**Ask.** Is distortion intentional and matched to the virtual lens, or does it make straight architecture and UI feel accidentally warped?

**Moves.** Apply distortion as a post or projection effect consistently, preserve crop/safe area, match focal length, correct or uncorrect deliberately, and keep UI undistorted unless diegetic.

**Verify.** Inspect straight lines at edges, camera rotation, aspect ratios, HUD readability, matching reference footage, and player comfort.

**Adjacent.** Chromatic aberration, vignetting, physical camera (aperture, shutter, ISO), safe area / overscan.

### Halation

**Meaning.** Bright light diffuses through film or sensor layers and creates a soft red/orange halo around intense highlights.

**Use.** Film emulation, night scenes, practical lights, cinematic stylization, and vintage camera looks.

**Ask.** Is halation constrained to intense highlights and stylistically justified rather than confused with generic bloom or color bleed?

**Moves.** Threshold carefully in HDR, use color-specific diffusion, keep radius subtle, order it relative to bloom/grain deliberately, and document it as a stylistic camera effect.

**Verify.** Inspect candles, neon, headlights, skin tones near highlights, exposure adaptation, temporal stability, and before/after grading comparisons.

**Adjacent.** Bloom / glare, film grain / sensor noise, tone mapping (ACES / AgX), color grading / LUT.

# Game craft — Audio and soundscape

Concepts for building a readable, immersive, and technically sustainable mix that supports orientation, emotion, and action.

### Spatial audio / HRTF

**Meaning.** Sounds are positioned in three-dimensional space using distance, direction, and head-related transfer cues so listeners can localize them.

**Use.** Threat awareness, navigation, immersion, multiplayer footsteps, accessibility cues, VR, and environmental storytelling.

**Ask.** Can players tell where important sounds originate accurately enough to act, especially above, below, behind, or around corners?

**Moves.** Use HRTF/binaural rendering where appropriate, preserve positional cues for critical sounds, tune distance attenuation, and avoid overcompressing directional information.

**Verify.** Test blind localization with headphones and speakers, rotating camera movement, vertical sources, occlusion, and mixed simultaneous sounds.

**Adjacent.** Occlusion / obstruction, reverb zones / convolution reverb, sound priority / voice limiting, feedback layering (sound + visual + haptic).

### Occlusion / obstruction

**Meaning.** Audio is filtered or attenuated when geometry blocks the path between source and listener; obstruction covers partial blockage while occlusion covers a fully blocked path.

**Use.** Footsteps behind walls, dialogue through doors, gunfire direction, environmental realism, stealth, and spatial readability.

**Ask.** Does sound change convincingly when a door, wall, or large object intervenes without making critical cues unintelligible?

**Moves.** Trace or approximate acoustic paths, apply frequency-dependent filtering, account for openings and room coupling, and expose material or portal-based behavior.

**Verify.** Walk source/listener positions around corners and thresholds; compare smoothness, intelligibility, directionality, and abrupt transitions.

**Adjacent.** Spatial audio / HRTF, reverb zones / convolution reverb, audio LOD, ambience beds.

### Reverb zones / convolution reverb

**Meaning.** Reverberation simulates how sound reflects in a space; convolution uses measured or authored impulse responses for more specific acoustic character.

**Use.** Caves, halls, tunnels, small rooms, outdoor spaces, underwater moments, dialogue clarity, and environmental transitions.

**Ask.** Does the soundscape change believably with room size, materials, and openings, or does one generic reverb follow the player everywhere?

**Moves.** Define zones and blending volumes, tune wet/dry mix, use impulse responses selectively, preserve speech clarity, and transition smoothly across boundaries.

**Verify.** Test crossing zone edges, opening doors, moving indoors/outdoors, and mixing multiple simultaneous sources in each space.

**Adjacent.** Occlusion / obstruction, ambience beds, adaptive / dynamic music, audio LOD.

### Doppler effect

**Meaning.** A sound's perceived pitch shifts when source and listener move relative to each other, rising on approach and falling as it passes.

**Use.** Vehicles, projectiles, flying creatures, racing, sci-fi movement, camera cuts, and fast-moving threats.

**Ask.** Do fast objects communicate speed and direction through pitch motion without becoming cartoonish or fatiguing?

**Moves.** Apply physically plausible scaling, clamp extreme shifts, coordinate with speed effects and animation, and disable or reduce Doppler for camera-relative sounds that would confuse.

**Verify.** Test pass-bys at varied speeds and angles, first-person versus cinematic cameras, slow motion, and networked/interpolated motion.

**Adjacent.** Spatial audio / HRTF, entity interpolation, feedback layering (sound + visual + haptic), audio LOD.

### Ambience beds

**Meaning.** Continuous layered background sound establishes place, scale, weather, time, and emotional tone beneath foreground effects.

**Use.** Environments, menus, exploration, transitions, tension building, accessibility context, and masking silence or asset repetition.

**Ask.** Does the world feel inhabited and spatially coherent even when no major event is happening?

**Moves.** Layer loops and one-shots, vary density over time, tie beds to location and time of day, avoid obvious loop points, and leave dynamic range for important sounds.

**Verify.** Listen for repetition fatigue over long sessions, boundary transitions, occlusion behavior, loudness balance, and whether critical cues remain audible.

**Adjacent.** Adaptive / dynamic music, reverb zones / convolution reverb, randomized variation (pitch, volume), ambient life.

### Randomized variation (pitch, volume)

**Meaning.** Repeated sounds are varied in pitch, timing, volume, sample choice, or envelope so repetition does not sound mechanical.

**Use.** Footsteps, impacts, gunfire, UI clicks, creature vocalizations, physics collisions, and repeated environmental one-shots.

**Ask.** Can listeners hear identical sample repetition during normal play, and does variation remain within the intended identity of the sound?

**Moves.** Use round-robin sample sets, controlled pitch/volume ranges, timing jitter, intensity-based layering, and rules that avoid repeated adjacent samples.

**Verify.** Trigger rapid and sparse repetitions, inspect spectrograms or logs for repeated assets, and listen for unnatural pitch or loudness jumps.

**Adjacent.** Sound priority / voice limiting, feedback layering (sound + visual + haptic), juice, ambience beds.

### Audio LOD

**Meaning.** Audio complexity is reduced with distance, importance, or resource pressure while preserving the sounds the player most needs to hear.

**Use.** Large crowds, physics collisions, open worlds, many simultaneous emitters, low-end hardware, and network-replicated events.

**Ask.** Which sounds can lose detail, update rate, spatial accuracy, or voice count before the player notices?

**Moves.** Budget voices and processing, simplify distant emitters, cluster similar sources, reduce update frequency, and protect gameplay-critical cues from downgrade.

**Verify.** Stress many emitters on target hardware; measure underruns, voice stealing, CPU cost, and perceived missing or popping sounds.

**Adjacent.** Sound priority / voice limiting, frame budget, spatial audio / HRTF, occlusion / obstruction.

### Adaptive / dynamic music

**Meaning.** Music changes in response to gameplay state, intensity, location, or player action rather than playing as one fixed track.

**Use.** Combat escalation, exploration, stealth, boss phases, emotional pacing, menus, and interactive narrative.

**Ask.** Does the music follow meaningful state changes without oscillating, drowning dialogue, or making transitions feel arbitrary?

**Moves.** Compose stems or vertical layers, use horizontal resequencing, define transition rules and cooldowns, align musical boundaries, and preserve silence as an intentional state.

**Verify.** Test rapid state changes, death/respawn, stealth detection loops, long combat, and transitions at awkward musical moments.

**Adjacent.** Ambience beds, feedback layering (sound + visual + haptic), difficulty curve / pacing, flow.

### Sound priority / voice limiting

**Meaning.** When too many sounds compete, the system chooses which voices play or continue based on importance, distance, audibility, and gameplay value.

**Use.** Battles, crowds, physics collisions, UI feedback, dialogue protection, low-end devices, and dense open worlds.

**Ask.** Can an unimportant repeated sound steal a voice from dialogue, a threat cue, or the player's own action feedback?

**Moves.** Assign priority classes, reserve critical channels, use distance/audibility culling, limit repeated instances per sound, and fade rather than hard-cut stolen voices.

**Verify.** Stress worst-case scenes and inspect which voices stop, how audibly they stop, CPU use, and whether critical sounds survive every time.

**Adjacent.** Audio LOD, feedback layering (sound + visual + haptic), spatial audio / HRTF, randomized variation (pitch, volume).


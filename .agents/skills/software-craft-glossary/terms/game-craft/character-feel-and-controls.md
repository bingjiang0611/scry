# Game craft — Character feel and controls

Concepts for making movement, camera, and control response feel immediate, forgiving, physical, and skillful. `Coyote time` and `Input buffering` are canonical in `terms/ux/input-forgiveness-and-errors.md`.

### Jump buffering

**Meaning.** A jump input pressed shortly before landing is remembered and executed when the character becomes grounded.

**Use.** Platformers, action games, movement systems, chained jumps, and any control where input timing is tighter than human reaction.

**Ask.** If the player presses jump a few frames too early, does the game respect the intent or silently drop the input?

**Moves.** Store a short jump-input timestamp, consume it when landing, tune the buffer window, and make the resulting jump feel immediate rather than delayed.

**Verify.** Test inputs just before landing at different frame rates; recorded playtests should show fewer “I pressed it” failures without causing unwanted jumps.

**Adjacent.** Input buffering, coyote time, input-to-photon latency, perceived latency.

### Acceleration curves

**Meaning.** Acceleration is shaped over speed or time rather than applied as one constant, controlling how quickly a character or vehicle builds momentum.

**Use.** Character movement, vehicles, flying, aiming, camera motion, and physics-driven objects.

**Ask.** Does the character start with enough immediacy while still requiring time or space to reach top speed?

**Moves.** Use high initial acceleration that tapers near maximum speed, expose curve parameters, and tune separately for ground, air, reversing, and turning.

**Verify.** Plot speed over time and compare stop-start responsiveness, drift, and the time needed to clear common level spacing.

**Adjacent.** Deceleration curves, air control, weight, momentum preservation.

### Deceleration / friction curves

**Meaning.** Slowing down is shaped through friction, braking, drag, or input release rather than an abrupt stop.

**Use.** Character movement, vehicles, ice or slick surfaces, camera motion, projectiles, and physical props.

**Ask.** Does stopping feel controllable and appropriate to the surface, or either instant and weightless or endless and slippery?

**Moves.** Tune friction by material and state, distinguish player braking from passive drag, and preserve enough control for correction while stopping.

**Verify.** Measure stopping distance and time on standard surfaces; test small input corrections while decelerating.

**Adjacent.** Acceleration curves, momentum preservation, weight, slope handling.

### Air control

**Meaning.** The amount of horizontal steering available while airborne.

**Use.** Platformers, action movement, jumping puzzles, knockback, flight, and skill-based traversal.

**Ask.** Can players meaningfully correct a jump arc after committing, or is every airborne mistake fully determined at takeoff?

**Moves.** Set separate airborne acceleration and maximum steering strength, limit instant reversal, and align camera/level readability with intended jump distance.

**Verify.** Test short hops, long jumps, and correction after moving-platform launches; compare completion rates and perceived fairness.

**Adjacent.** Variable jump height, apex hang, momentum preservation, input buffering.

### Variable jump height

**Meaning.** Holding jump longer produces a higher jump, while releasing early shortens it.

**Use.** Platformers and action games that need expressive movement with one input.

**Ask.** Can the player choose small hops and full jumps without learning a separate button or perfect initial timing?

**Moves.** Apply lower gravity or continued upward force while held, cut upward velocity on early release, clamp minimum/maximum heights, and tune with level metrics.

**Verify.** Measure consistent minimum and maximum jump heights across frame rates; test whether players can hit intended low ceilings and high ledges.

**Adjacent.** Apex hang, fast fall, jump buffering, air control.

### Apex hang / gravity modulation

**Meaning.** Gravity changes across the jump arc, often reducing near the apex so the character lingers briefly and the arc feels controlled.

**Use.** Platformers, action combat, cinematic movement, and jumping where landing readability matters.

**Ask.** Does the jump feel too floaty throughout, too abrupt at the top, or appropriately weighted while still readable?

**Moves.** Use different upward, downward, and apex gravity multipliers; define a small apex velocity band; tune in units of level geometry rather than raw numbers.

**Verify.** Plot vertical velocity and compare frame-rate-independent jump arcs; test landing accuracy under variable jump height.

**Adjacent.** Variable jump height, fast fall, acceleration curves, weight.

### Fast fall

**Meaning.** A player-controlled way to accelerate downward, usually by pressing down or releasing jump early.

**Use.** Platformers, aerial combat, speedrunning, vertical levels, and evasive movement.

**Ask.** Can the player intentionally shorten airtime without waiting for normal gravity?

**Moves.** Add a downward input state, cap terminal velocity, preserve some horizontal control, and provide clear visual or audio feedback.

**Verify.** Compare fall times and landing accuracy with and without fast fall; test accidental activation on controllers.

**Adjacent.** Variable jump height, apex hang, input dead zones, momentum preservation.

### Corner correction

**Meaning.** When a moving character barely clips a corner, the system nudges them around it instead of stopping or snagging.

**Use.** Platforming, tight corridors, collision avoidance, climbing, dashing, and movement around complex geometry.

**Ask.** Do small collision imperfections create frustrating snags even when the player’s intent is obvious?

**Moves.** Probe nearby free space, apply small positional correction within strict limits, prioritize movement direction, and never teleport through meaningful blockers.

**Verify.** Test grazing collisions at low and high speeds from multiple angles; correction should be invisible rather than rubbery or exploitable.

**Adjacent.** Ledge forgiveness, step-up, slope handling, input forgiveness.

### Ledge forgiveness

**Meaning.** The game tolerates small positional or timing errors around ledges so near-misses behave the way players expect.

**Use.** Ledge grabs, jumps from platform edges, climbing, mantling, and falling through narrow gaps.

**Ask.** Does the system punish players for being visually close enough even when the physical state differed by a few centimeters or frames?

**Moves.** Use coyote windows, ledge snap radii, forgiving grab cones, and clear visual alignment cues; expose distance/angle requirements in level metrics.

**Verify.** Test edge cases from different speeds, heights, and input timings; compare player reports of fairness, not only completion rates.

**Adjacent.** Coyote time, corner correction, jump buffering, readability.

### Step-up / step offset

**Meaning.** The maximum vertical obstruction a character can automatically step over without jumping.

**Use.** Stairs, curbs, uneven terrain, debris, thresholds, and navigation meshes.

**Ask.** Does the character get stuck on visually trivial geometry, or climb steps so large that level boundaries lose meaning?

**Moves.** Choose a step height relative to character scale, smooth camera motion over steps, align collision geometry with art, and test with moving platforms.

**Verify.** Walk across representative terrain and props; log snags, foot sliding, camera pops, and unintended access.

**Adjacent.** Slope handling, corner correction, inverse kinematics, environmental affordance.

### Slope handling

**Meaning.** Movement, friction, jumping, and grounding behave intentionally on inclined surfaces.

**Use.** Terrain traversal, stairs, roofs, ramps, vehicles, sliding, and physics interactions.

**Ask.** Does the character accelerate downhill, struggle uphill, slide on steep surfaces, and remain grounded in a way that matches the fiction?

**Moves.** Project movement onto the slope plane, define maximum walkable slope, tune slope friction and jump direction, and avoid jitter at transition seams.

**Verify.** Test constant-speed traversal up/down slopes, jump landings, sharp slope changes, and high frame rates.

**Adjacent.** Step-up, friction curves, momentum preservation, inverse kinematics.

### Momentum preservation

**Meaning.** Velocity and direction carry through state transitions rather than being reset whenever animation or movement mode changes.

**Use.** Jumping, sliding, grappling, knockback, vehicle collisions, dash transitions, physics objects, and animation changes.

**Ask.** Does speed vanish at transition seams, making movement feel artificial or breaking player expectation?

**Moves.** Carry velocity through state changes, transform it into the new frame of reference, clamp only intentionally, and separate cosmetic animation from physical state.

**Verify.** Measure speed before/during/after jumps, landings, dashes, collisions, and scripted transitions at multiple frame rates.

**Adjacent.** Velocity handoff, acceleration curves, air control, root motion.

### Camera lead / look-ahead

**Meaning.** The camera shifts slightly ahead of the player’s motion or aim so more of the relevant future space is visible.

**Use.** Fast platformers, racing, twin-stick aiming, side-scrollers, and any game where players need anticipation rather than a centered view.

**Ask.** Does the player spend time looking at empty space behind the character while important hazards remain off-screen ahead?

**Moves.** Offset the camera target using velocity, aim direction, or predicted path; clamp the lead, smooth transitions, and reduce it when the player stops.

**Verify.** Record high-speed turns and direction reversals; the camera should reveal useful space without nausea-inducing lag or overshoot.

**Adjacent.** Camera damping, momentum preservation, perceived latency, wayfinding.

### Camera damping / smoothing

**Meaning.** The camera follows a target with controlled lag instead of rigidly copying every movement.

**Use.** Character cameras, vehicle cameras, spectator views, cinematic framing, and noisy input filtering.

**Ask.** Does the camera transmit every small correction as jitter, or lag so much that control feels disconnected?

**Moves.** Use critically damped or frame-rate-independent smoothing, separate rotation and position response, and reduce smoothing during precise aim.

**Verify.** Test rapid reversals, small corrections, and high/low frame rates; motion should be stable without rubbery delay.

**Adjacent.** Camera lead, hysteresis, frame-rate independence, perceived latency.

### Aim assist / magnetism

**Meaning.** The game subtly helps aim input acquire or track targets, especially on analog sticks or touch input.

**Use.** Shooters, action games, accessibility, controller support, and precision-targeting under occlusion or motion.

**Ask.** Does assistance compensate for input limitations without making decisions for the player or becoming exploitable?

**Moves.** Separate target snapping, friction/slowdown, and rotational assist; tune radius and strength; respect competitive rules and accessibility needs.

**Verify.** Test target acquisition at multiple ranges, target crossing, aim duplication in multiplayer, and whether skilled players can still miss meaningfully.

**Adjacent.** Input dead zones, turn rate, response curves, accessibility.

### Input dead zones / response curves

**Meaning.** Dead zones ignore tiny unintended stick movement, while response curves map input displacement to in-game response nonlinearly.

**Use.** Analog sticks, triggers, steering, aiming, camera control, and accessibility tuning.

**Ask.** Does the character drift from neutral input, feel unresponsive near center, or jump too quickly to maximum output?

**Moves.** Set inner/outer dead zones, rescale the remaining range, choose curve shapes for precision versus speed, and expose calibration or sensitivity options.

**Verify.** Test multiple controllers, stick wear, small corrections, full deflection, and frame-rate independence.

**Adjacent.** Aim assist, turn rate, input remapping, input buffering.

### Turn rate / sensitivity curves

**Meaning.** The mapping from input to camera or character rotation speed, often changing with input magnitude or context.

**Use.** Camera aiming, vehicles, flight, mouse/controller parity, accessibility, and scoped versus unscoped aim.

**Ask.** Can players make both precise small adjustments and fast large turns without changing grip or fighting acceleration?

**Moves.** Separate horizontal/vertical sensitivity, define acceleration and caps deliberately, preserve consistent muscle memory across contexts, and expose settings.

**Verify.** Use repeatable flick/tracking tests, measure degrees per input, and compare low/high frame rates and input devices.

**Adjacent.** Response curves, aim assist, camera damping, perceived latency.

### Weight / heft

**Meaning.** The perceived mass or effort of movement and impact, created through acceleration, timing, sound, camera, animation, and resistance.

**Use.** Characters, vehicles, weapons, doors, heavy objects, combat, camera motion, and physical UI objects.

**Ask.** Does a heavy thing require visibly more effort to start, stop, and redirect, or does it move with the same instant response as a light thing?

**Moves.** Shape acceleration and deceleration, add anticipation and follow-through, tune sound and hit feedback, and preserve enough responsiveness for fairness.

**Verify.** Compare perceived weight with actual input-to-response timing; heavy should not become merely laggy.

**Adjacent.** Acceleration curves, momentum preservation, hitstop, feedback layering.


# Game craft — Animation and tactile feedback

Concepts for making actions readable and physically satisfying through animation, sensory feedback, and carefully restrained emphasis. `Hitstop`, `Impact frame`, `Anticipation`, `Follow-through`, `Juice`, and `Ease-out versus ease-in` are canonical in `terms/ux/interaction-and-motion.md`. Together these files cover the animation principles (anticipation, follow-through, overshoot) that make motion readable rather than merely decorated.

### Screen shake / trauma

**Meaning.** A brief camera perturbation driven by impact intensity; trauma systems accumulate shake energy and decay it over time.

**Use.** Explosions, heavy hits, collisions, earthquakes, recoil, damage feedback, and dramatic moments.

**Ask.** Does a powerful event move the camera enough to feel physical without making the scene unreadable or uncomfortable?

**Moves.** Scale shake amplitude and frequency with event strength, use noise rather than linear jitter, decay quickly, and provide reduced-motion or shake intensity settings.

**Verify.** Capture repeated weak and strong impacts; strong events should feel heavier while aim, navigation, and readability recover quickly.

**Adjacent.** Impact frame, hitstop, haptics, motion comfort, feedback layering.

### Animation cancelling

**Meaning.** One animation or action can interrupt another before completion, trading polish for control or enabling advanced techniques.

**Use.** Combat, dash/cancel systems, reloads, ability chains, competitive movement, and responsive interactions.

**Ask.** Which parts of an action are commitment, and which parts are safe to cancel without breaking readability or balance?

**Moves.** Define explicit cancel windows, prioritize input responsiveness, preserve state consistency, and prevent unintended infinite chains.

**Verify.** Frame-step cancel timing, test buffering through transitions, and check both player feel and competitive exploitability.

**Adjacent.** Interruptibility, input buffering, anticipation, readability.

### Overshoot

**Meaning.** Motion passes slightly beyond its target and then returns, making movement feel elastic, energetic, or physically alive.

**Use.** Impacts, UI-like game feedback, character motion accents, camera easing, springy props, and playful interfaces.

**Ask.** Does motion stop dead when energy should remain, or oscillate so long that control feels delayed?

**Moves.** Use spring damping or a short easing curve, scale overshoot with impact strength, and reduce or remove it for precision-critical motion.

**Verify.** Inspect position and velocity curves; settling should be fast, stable, frame-rate independent, and comfortable.

**Adjacent.** Anticipation, follow-through, squash and stretch, camera damping.

### Squash and stretch

**Meaning.** Deforming an object along its motion or impact direction preserves volume while exaggerating energy.

**Use.** Jumping, landing, impacts, cartoon movement, object pickups, enemy reactions, and playful feedback.

**Ask.** Does deformation clarify direction and force, or does it distort the object so much that silhouette and readability suffer?

**Moves.** Stretch in the direction of travel, squash on impact, preserve approximate volume, keep duration short, and scale intensity with speed or force.

**Verify.** Review frame-by-frame silhouettes and play at target frame rate; compare with reduced-motion settings.

**Adjacent.** Anticipation, follow-through, impact frame, juice.

### Easing curves

**Meaning.** A curve controls how a value accelerates, decelerates, or settles over time rather than changing linearly.

**Use.** Character acceleration, camera motion, UI feedback, ability anticipation, object movement, and animation blending.

**Ask.** Does the chosen curve match the physical or emotional meaning: instant attack, soft landing, heavy start, or gentle settle?

**Moves.** Choose ease-out for quick response, ease-in for build-up, and spring/custom curves for physical motion; keep semantic use consistent across the game.

**Verify.** Compare motion curves numerically and visually at target frame rates; test whether interactive motion can be interrupted cleanly.

**Adjacent.** Acceleration curves, overshoot, interruptibility, juice.

### Root motion

**Meaning.** Character movement is driven by the animation’s root transform rather than by separate code-controlled displacement.

**Use.** Attacks, dodges, vaults, climbs, cinematic moves, and animation-authored traversal.

**Ask.** Should the animation determine exact displacement, or should gameplay control velocity and use animation as presentation?

**Moves.** Use root motion for tightly authored actions, extract motion into gameplay state when needed, avoid sliding at transitions, and reconcile collisions along the path.

**Verify.** Compare capsule movement to animation displacement across uneven terrain, slopes, network replication, and interrupted actions.

**Adjacent.** Motion matching, procedural animation, animation cancelling, collision handling.

### Motion matching

**Meaning.** An animation system continuously selects motion clips whose pose and trajectory best match the character’s current state and desired future path.

**Use.** High-quality locomotion, sports games, realistic characters, and systems with many directional starts/stops/turns.

**Ask.** Are locomotion transitions natural because the system chooses the right clip, or does a small state machine create repeated blending artifacts?

**Moves.** Build a searchable pose/trajectory database, define cost weights, maintain good source motion, and budget memory/query time.

**Verify.** Inspect foot sliding, trajectory error, transition quality, query cost, and behavior in unrepresented edge cases.

**Adjacent.** Root motion, inverse kinematics, procedural animation, animation state machines.

### Inverse kinematics (IK) / foot planting

**Meaning.** Inverse kinematics calculates joint positions so an end effector such as a foot or hand reaches a target; foot planting uses IK to keep feet aligned with terrain.

**Use.** Terrain traversal, stairs, ladders, climbing, aiming, grabbing, and contact-sensitive animation.

**Ask.** Do feet or hands slide through the world when the underlying animation does not match geometry?

**Moves.** Raycast contact points, constrain IK within anatomical limits, blend in/out carefully, and disable or reduce correction during fast motion when artifacts dominate.

**Verify.** Test slopes, steps, moving platforms, sharp transitions, and animation cancellation; inspect popping and knee/elbow artifacts.

**Adjacent.** Procedural animation, motion matching, step-up, slope handling.

### Procedural animation

**Meaning.** Animation is generated or modified at runtime from rules, physics, or constraints instead of playing only fixed clips.

**Use.** Character secondary motion, aiming, climbing, creature movement, vehicles, props, tails, ropes, and reactive world objects.

**Ask.** Which motion should adapt continuously to state, and which requires authored keyframes for identity or readability?

**Moves.** Combine authored poses with procedural layers, clamp solver output, keep control parameters stable, and preserve artistic silhouette.

**Verify.** Test extreme poses, low frame rates, network replication, and transitions into/out of authored animation.

**Adjacent.** Inverse kinematics, ragdoll, motion matching, root motion.

### Ragdoll / active ragdoll

**Meaning.** A ragdoll lets physics drive a character body; an active ragdoll adds muscle-like forces or constraints so the body partially poses or balances itself.

**Use.** Deaths, knockdowns, physics comedy, impacts, crowd reactions, and emergent physical interaction.

**Ask.** Should the body collapse passively, attempt to protect or right itself, or blend back into authored animation?

**Moves.** Define joint limits and collision shapes, blend from animation into physics, stabilize impulses, and provide a controlled recovery path.

**Verify.** Test high-impact edge cases, stairs, narrow spaces, performance with multiple bodies, and repetitive motion artifacts.

**Adjacent.** Procedural animation, inverse kinematics, hitstop, systemic design.

### Feedback layering (sound + visual + haptic)

**Meaning.** Multiple channels — animation, sound, particles, camera, controller vibration, UI, and lighting — reinforce the same event at different intensities.

**Use.** Hits, pickups, confirmations, damage, success, failure, environmental cues, and tutorialization.

**Ask.** Is the event legible if one channel is missed, or do all channels shout so loudly that importance is impossible to rank?

**Moves.** Assign each channel a role, scale intensity by importance, synchronize the key frame, and leave enough contrast for rare critical events.

**Verify.** Test with sound off, reduced effects, color-vision differences, and repeated combat; users should still understand cause and effect.

**Adjacent.** Juice, hitstop, haptics, readability, accessibility.

### Haptics / rumble

**Meaning.** Vibration or force feedback communicates physical events through the player’s hands.

**Use.** Impacts, recoil, engine texture, surface changes, damage, success feedback, accessibility cues, and immersion.

**Ask.** Does vibration add information or texture, or is it constant noise that players disable?

**Moves.** Use short envelopes, vary intensity/frequency by event, reserve strong rumble for major impacts, and expose intensity settings.

**Verify.** Test supported controllers, duration, battery impact, comfort, and whether players can identify important events by feel.

**Adjacent.** Adaptive triggers, feedback layering, hitstop, motion comfort.

### Adaptive triggers

**Meaning.** Triggers change resistance or vibration dynamically to communicate tension, recoil, jams, surfaces, or state.

**Use.** Weapons, tools, vehicles, braking, drawing a bow, scanning, and interactions where finger pressure can represent force.

**Ask.** Does trigger resistance communicate a meaningful state, or does it fight the player during repeated or precise input?

**Moves.** Map resistance to clear simulation state, avoid fatigue, provide accessibility alternatives, and fail gracefully on unsupported hardware.

**Verify.** Test long sessions, rapid repeated presses, accessibility needs, and player comprehension without tutorial text.

**Adjacent.** Haptics, response curves, feedback layering, input remapping.

### Readability / telegraphing

**Meaning.** Visual, audio, and motion cues make important events, threats, and intentions understandable before or as they happen.

**Use.** Enemy attacks, hazards, interactables, boss phases, environmental puzzles, feedback, and multiplayer awareness.

**Ask.** Can the player tell what matters, what is about to happen, and what caused the outcome under realistic clutter and time pressure?

**Moves.** Use silhouette, anticipation, contrast, timing, animation cues, sound signatures, and consistent visual language; remove effects that compete with critical information.

**Verify.** Run blind playtests and ask players to explain what happened; measure reaction time and mistaken cause attribution.

**Adjacent.** Affordance, signifier, anticipation, feedback layering.


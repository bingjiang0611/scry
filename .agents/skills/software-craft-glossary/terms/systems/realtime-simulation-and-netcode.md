# Systems — Real-time simulation and netcode

Concepts for responsive, fair, and coherent real-time simulation under latency, packet loss, limited bandwidth, adversarial behavior, and overall systems correctness.

### Client-side prediction

**Meaning.** The local client simulates the player’s own actions immediately before the server confirms them.

**Use.** Character movement, aiming, abilities, physics interactions, and any input that must feel responsive despite network delay.

**Ask.** Does the local player wait a round trip before seeing their own movement, or does prediction hide that latency safely?

**Moves.** Predict only what the client can plausibly know, buffer inputs with sequence numbers, share simulation code with the server, and correct divergence through reconciliation.

**Verify.** Test at controlled latencies and packet loss; compare input-to-response feel, correction frequency, and visible snapping.

**Adjacent.** Server reconciliation, authoritative server, perceived latency, rollback netcode.

### Server reconciliation

**Meaning.** The client reapplies unacknowledged inputs on top of the authoritative server state after receiving a correction.

**Use.** Client-predicted movement and actions in client-server games.

**Ask.** When prediction is wrong, does the client repair state smoothly and correctly instead of teleporting or losing inputs?

**Moves.** Store input history, match server acknowledgements, resimulate pending inputs, and blend or hide small corrections where appropriate.

**Verify.** Inject latency, packet loss, and intentional prediction errors; inspect final-state consistency, camera pops, and repeated corrections.

**Adjacent.** Client-side prediction, rubber-banding, deterministic simulation, rollback netcode.

### Rubber-banding (network)

**Meaning.** A player or object visibly snaps or is pulled back when the authoritative state overrides a divergent predicted position.

**Use.** Diagnosing prediction/replication problems in networked movement.

**Ask.** Are visible corrections rare and small, or does normal play repeatedly teleport because prediction and authority disagree?

**Moves.** Reduce simulation divergence, align physics and timestamps, correct through reconciliation, use smoothing for remote entities, and fix packet loss or clock problems.

**Verify.** Measure correction magnitude/frequency by latency and packet loss; inspect player-visible snaps during turning, collisions, and ability use.

**Adjacent.** Server reconciliation, entity interpolation, Rubber-banding, Rubber-banding (difficulty).

### Entity interpolation

**Meaning.** Remote entities are rendered between buffered snapshots from the past, producing smooth motion at the cost of additional delay.

**Use.** Remote players, NPCs, vehicles, projectiles, and replicated physics objects.

**Ask.** Is remote motion smooth enough to read, and is the interpolation delay appropriate for the game’s competitive needs?

**Moves.** Buffer snapshots, interpolate position/rotation/animation state, adapt to jitter without hiding real time, and extrapolate only within strict limits.

**Verify.** Inspect motion continuity under jitter, packet loss, changing tick rates, and entity spawn/despawn boundaries.

**Adjacent.** Jitter buffer, extrapolation, tick rate, input-to-photon latency.

### Extrapolation / dead reckoning

**Meaning.** The client estimates future state from the last known velocity or behavior when fresh network data is missing.

**Use.** Remote entity motion, packet-loss tolerance, low-bandwidth replication, and vehicles or projectiles with predictable motion.

**Ask.** How long can the game extrapolate before error becomes worse than simply waiting for data?

**Moves.** Bound extrapolation time, use physics/behavior models where appropriate, blend back to authoritative state, and disable prediction around sharp decisions.

**Verify.** Compare positional error and visual popping under controlled loss and latency for straight-line, turning, and collision-heavy motion.

**Adjacent.** Entity interpolation, dead reckoning error, jitter buffer, server reconciliation.

### Lag compensation / rewind

**Meaning.** The server rewinds relevant world state to approximately what a shooter saw when the input was made, so hits are judged fairly despite latency.

**Use.** Hitscan weapons, projectiles, melee detection, competitive shooters, and server-authoritative combat.

**Ask.** Which player’s timeline should be trusted, and how much rewind is fair before low-latency players become disadvantaged?

**Moves.** Store bounded historical positions/hurtboxes, timestamp inputs consistently, cap rewind windows, and validate against abuse or impossible states.

**Verify.** Test hit registration across latency distributions, packet loss, moving targets, tick rates, and adversarial timestamp manipulation.

**Adjacent.** Authoritative server, rollback netcode, clock synchronization, cheat resistance.

### Rollback netcode

**Meaning.** Participants simulate locally and roll back/resimulate state when delayed remote inputs arrive, commonly used in peer-to-peer fighting and sports games.

**Use.** Deterministic lockstep-style games, fighting games, small-session competitive games, and input-delay-sensitive genres.

**Ask.** Can the game keep inputs responsive while preserving identical simulation results across peers?

**Moves.** Make simulation deterministic, compact state or input history, bound rollback windows, hide corrections visually, and choose input delay adaptively.

**Verify.** Measure rollback frequency/duration, desync detection, input latency, visual artifacts, and behavior across realistic network conditions.

**Adjacent.** Determinism, client-side prediction, server reconciliation, floating-point determinism.

### Authoritative server

**Meaning.** The server is the final source of truth for important game state and validates client actions rather than trusting clients.

**Use.** Multiplayer correctness, competitive fairness, inventory, economy, combat resolution, anti-cheat, and persistent worlds.

**Ask.** Which decisions must the server own because a malicious or buggy client cannot be trusted?

**Moves.** Treat client input as intent, validate actions against authoritative state, replicate only necessary state, and design recovery when clients disagree.

**Verify.** Attempt forged movement, fire-rate, inventory, and interaction requests; confirm rejection, correction, logging, and non-disruptive handling.

**Adjacent.** Lag compensation, cheat resistance, server reconciliation, client-side prediction.

### Tick rate

**Meaning.** The frequency at which the server or simulation advances authoritative game state.

**Use.** Multiplayer responsiveness, hit registration, physics consistency, bandwidth planning, and latency analysis.

**Ask.** Is the simulation frequent enough for competitive feel without making CPU and bandwidth cost unjustifiable?

**Moves.** Choose tick rate by game precision, separate simulation/render/network rates, prioritize important entities, and measure actual cost under full population.

**Verify.** Compare input-to-photon latency, hit registration, CPU frame time, bandwidth, and perceived smoothness at realistic player counts.

**Adjacent.** Input-to-photon latency, bandwidth budget, entity interpolation, frame budget.

### Snapshot compression / delta encoding

**Meaning.** Network updates send compressed state or only what changed since an acknowledged baseline rather than full snapshots every tick.

**Use.** Large worlds, many entities, bandwidth-constrained sessions, and server scaling.

**Ask.** What data truly changed for this client, and what happens when the baseline acknowledgement is lost?

**Moves.** Quantize fields, use delta baselines, prioritize reliable control messages separately, compress batches, and design resynchronization after loss.

**Verify.** Measure bits per second per player/entity, reconstruction correctness, loss recovery, CPU cost, and worst-case packet sizes.

**Adjacent.** Bandwidth budget, interest management, tick rate, authoritative server.

### Interest management / relevancy

**Meaning.** The server sends each client only the entities and events relevant to that client’s position, visibility, importance, or gameplay context.

**Use.** Open worlds, large battles, MMOs, spatial partitioning, bandwidth scaling, and cheat reduction.

**Ask.** Which entities can this client perceive or interact with now, and how does relevancy change as they move or look around?

**Moves.** Partition space, prioritize entities, use area-of-interest and visibility rules, handle entering/leaving sets cleanly, and avoid revealing hidden information too early.

**Verify.** Inspect bandwidth and correctness during dense scenes, high-speed movement, occlusion, spawn/despawn churn, and observer/free-camera modes.

**Adjacent.** Snapshot compression, bandwidth budget, cheat resistance, streaming.

### Jitter buffer

**Meaning.** A small buffer smooths irregular packet arrival times so playback or simulation can use data at a steadier cadence.

**Use.** Entity interpolation, voice chat, streaming media, lockstep networking, and remote-input timing.

**Ask.** Is the buffer large enough to absorb jitter without adding unnecessary delay?

**Moves.** Adapt buffer depth to observed jitter, handle underruns/overruns explicitly, and separate latency-sensitive control data from smooth playback data.

**Verify.** Measure delay, underrun frequency, correction artifacts, and packet arrival distributions across real network conditions.

**Adjacent.** Entity interpolation, clock synchronization, extrapolation, input-to-photon latency.

### Clock synchronization

**Meaning.** Network participants align timestamps well enough to order events, schedule simulation, and compare latency consistently.

**Use.** Lag compensation, replication, replay, prediction, distributed logs, voice/video, and cross-machine measurement.

**Ask.** Are event times comparable across machines, or do clock offset and drift make ordering and latency calculations unreliable?

**Moves.** Use a network time protocol or game-specific sync, estimate offset and round-trip time together, smooth drift, and never assume raw local clocks agree.

**Verify.** Measure offset stability, drift, timestamp monotonicity, packet reordering behavior, and rewind-window accuracy.

**Adjacent.** Lag compensation, jitter buffer, tick rate, determinism.

### Input-to-photon latency

**Meaning.** The total delay from a physical input to the resulting light reaching the player’s eyes, including input sampling, simulation, rendering, compositing, display, and network time.

**Use.** Competitive games, camera control, UI responsiveness, VR comfort, cloud gaming, and perceived performance diagnosis.

**Ask.** Which pipeline stage contributes most to end-to-end response delay?

**Moves.** Measure input sampling, simulation cadence, render queue depth, presentation mode, network round trip, and display latency; reduce queueing before adding visual smoothing.

**Verify.** Use high-speed camera or hardware latency tools, compare settings and devices, and report percentiles rather than only averages.

**Adjacent.** Perceived latency, tick rate, frame pacing, client-side prediction.

### Bandwidth budget

**Meaning.** A deliberate limit on average and burst network data per client, server, or entity, balanced against fidelity and responsiveness.

**Use.** Multiplayer architecture, large worlds, mobile networks, server cost control, and replication design.

**Ask.** Which updates justify their bits, and what degrades first when the budget is exceeded?

**Moves.** Prioritize relevant state, compress and delta encode, rate-limit low-importance entities, batch events, and measure worst-case rather than only empty-world traffic.

**Verify.** Capture bits per second by channel during dense gameplay, packet loss, player surges, and low-end network constraints.

**Adjacent.** Snapshot compression, interest management, tick rate, graceful degradation.

### Cheat resistance

**Meaning.** The design reduces the value or feasibility of cheating rather than assuming detection alone can make clients trustworthy.

**Use.** Competitive multiplayer, economies, leaderboards, user-generated sessions, anti-tamper planning, and authoritative architecture.

**Ask.** What can a modified client know, control, or forge, and what damage follows if it does?

**Moves.** Keep authority server-side, minimize hidden information sent to clients, validate impossible actions, rate-limit abuse, record evidence, and layer detection with privacy-conscious review.

**Verify.** Threat-model common cheats, test forged packets and memory-modified behavior, inspect telemetry false positives, and review ban/appeal workflows.

**Adjacent.** Authoritative server, interest management, lag compensation, security posture.

### Determinism

**Meaning.** The same initial state and inputs produce the same simulation outputs every time.

**Use.** Replays, rollback netcode, lockstep multiplayer, reproducible bugs, automated tests, procedural generation, and debugging.

**Ask.** If the same inputs are replayed, does the simulation diverge because of frame rate, ordering, randomness, floating point, or hidden external state?

**Moves.** Fix update order, seed randomness explicitly, isolate wall-clock and rendering effects, quantize or constrain nondeterministic operations, and hash simulation state.

**Verify.** Replay recorded inputs and compare state hashes across repeated runs, machines, frame rates, and build configurations.

**Adjacent.** Fixed timestep, floating-point determinism, rollback netcode, golden tests.

### Fixed timestep

**Meaning.** Simulation advances in constant-size time steps, while rendering interpolates or otherwise adapts to variable display timing.

**Use.** Physics consistency, deterministic gameplay, replays, networking, stable tuning, and frame-rate-independent logic.

**Ask.** Does gameplay behavior change merely because the display runs at 30, 60, 144, or variable frames per second?

**Moves.** Accumulate real time, run a bounded number of fixed simulation steps, interpolate rendering, and separate simulation rate from frame rate.

**Verify.** Compare movement arcs, hit timing, jump height, physics stacks, and AI decisions across frame rates and dropped-frame scenarios.

**Adjacent.** Determinism, frame budget, camera damping, rollback netcode.

### Floating-point determinism

**Meaning.** Floating-point operations produce bit-identical results across runs, platforms, compilers, or hardware only when many implementation details are controlled.

**Use.** Lockstep games, rollback netcode, cross-platform replays, physics reproducibility, and distributed simulation.

**Ask.** Which parts of the simulation require bit-identical behavior, and which merely need stable, bounded behavior?

**Moves.** Control operation order, compiler optimizations, math libraries, precision modes, SIMD behavior, and platform differences; consider fixed-point arithmetic where justified.

**Verify.** Compare serialized state hashes across supported platforms and builds; isolate the first diverging operation rather than treating desyncs as random.

**Adjacent.** Determinism, rollback netcode, large-world coordinates, regression gates.

### Large-world coordinates / origin rebasing

**Meaning.** Very large worlds suffer precision artifacts when positions are far from the origin; origin rebasing shifts the coordinate origin closer to the active scene.

**Use.** Open worlds, space games, flight simulators, planet-scale maps, streaming worlds, and multiplayer positioning.

**Ask.** Do jittering vertices, unstable physics, broken animation, or navigation errors increase as the player travels far from zero?

**Moves.** Use origin rebasing, relative-to-camera rendering, double precision where appropriate, hierarchical coordinates, or cell-local spaces with careful transforms.

**Verify.** Test rendering, physics, animation, AI, networking, and save/load at extreme distances from the original origin.

**Adjacent.** Floating-point determinism, streaming, determinism, world partitioning.


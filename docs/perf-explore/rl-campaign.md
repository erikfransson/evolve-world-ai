# RL speed campaign (perf-rl, 2026-11-24 to 2026-11-25)

Goal: faster RL Arena and envs, headless and in the browser, bit-identical for the same seed, gains general (no paths shaped to one env or today's founders).
Branch perf-rl sits on t11-hunt (46d0bf5a): batched PPO (`mlpBatch.ts`), `crowdRollout.ts`, `selfPlay.ts`, league.
The shared engine (src/sim outside sim/rl, wasm kernels, world step) belongs to the perf2 campaign; engine ideas are listed as mechanisms only.

## Results

| Idea                                   | Mechanism                                                      | Measured factor                          | Verdict |
| -------------------------------------- | -------------------------------------------------------------- | ---------------------------------------- | ------- |
| playSec, evalSec in the self-play log  | wall timers around `pool.play` and the held-out check          | none (measure only)                      | merged on perf-rl |
| R1 critic update on a helper thread     | critic forward, backward, clip and Adam on a worker (criticOffload.ts) while main does the policy, Atomics handshake per minibatch | bit-identical (sp, spe sha equal at threads 2); main-thread learn CPU 0.53-0.55x; learn wall at --threads 2 not shown (min 14.64 vs 14.79 s, medians 20.9 vs 18.9 s at load 17-20, cpus 0,1 contended); total CPU about +7% | kept on branch, wall gain needs a quiet 2-core measurement |
| Live bench stops when every tracked copy is dead | `liveWorldScore` break on a poll tick (t11Bench.ts) | zero-brain learner, 3 alternating pairs, cpus 0,1: min 133.6 s vs 181.5 s (0.74), median 0.70; same per-world scores; survivors unchanged | kept |
| Persistent workers for `scoreEnvs` (held-out check) | kept Workers take one job per message instead of a spawn plus module load per call | 6 calls of 1 seed x founders envs, 2 threads, 3 pairs: 6.7-12.2 s vs 26.6-35.9 s (min ratio 0.25); identical scores | kept |
| rlProof through the helper pool | baselines, checkpoints on `RlPool.rewards`, `--learner ppo` on `Ppo.stepWith`; new `RlPool.setPlan` | ES proof (nibble, 5 pairs, 2 threads, cpus 0,1): min 9.84 vs 7.15 s (0.73), median 0.75; PPO: min 0.96, median 0.88 (not resolved at load 16); outputs equal | kept |
| Longest-first dispatch in leaguePool | order jobs by seconds x bodies, results by id | sim from measured per-job CPU (12 rounds, 2 threads): 7.797 s both orders, oracle order only 5% better; wall pairs unresolved (load 17) | rejected |
| Tapered ES batches in `RlPool.rewards` | shrinking last batches | sim from measured episode CPU: 0.78-1.00 of uniform, typical 0.92-0.99; wall A/B (5 pairs, rlBenchIter) min 25.8 vs 27.7 s, no gain | rejected |
| t11 vs development rlBenchPpo          | 5 alternating pairs, small/big/lean, 3 iters                   | no difference beyond the ±10% spread     | study   |
| R2 WASM kernel for MlpBatch            | `mlpBatch.wat` (f64x2, two columns per lane, mul then add, same sum order): layer 0 forward (register tiles of 8/4/2 outputs) and gradient, dense forward and backward; one instance per SparseRows, JS loops as fallback | sp CPU 1.29x median (min 1.20x, pairs 1.19-1.33), ppo 1.36x (pairs 1.24-1.47), learn wall 24.8 to 13.5 s; MlpBatch alone 2.9-3.5x (micro, CPU) | kept on perf-rl-r2, fingerprints equal |
| R4a SparseRows values (perf-rl-r4) | store nonzero obs values beside indices | micro 2-4% on the JS path only | dropped in the integration: the WASM kernel replaces those loops, only the unused JS fallback would gain |
| Arena page: preview brain every 2nd frame, gallery tick 30 fps (250 ms while training), runbar without backdrop blur | the network redraw (shadowBlur, lighter strokes) was about 210 of 280 main-thread ms/s of the idle page | idle main-thread CPU 265-280 to 200-210 ms/s (-25%) at load 20; clean last pair 377 to 209 (-45%) | kept (display only) |
| Arena page: tile repaints capped at 30 fps | tiles repaint per display frame during a run                | training main CPU 1.5 to 1.2 ms per frame but no drop per second (frame loop dominated by other work) | rejected, reverted |
| R5/R7 rollout forward in the MlpBatch kernel (perf-rollout) | `MlpForward` (mlpBatch.ts): policy and critic weights packed once per `playCrowd` into a kernel instance reused across rollouts, a tick's inputs of one policy go through the kernel's `first` and `dense` in one run, a body's critic values in one run at the end; playRollout (ppo workload) untouched | sp CPU 5 pairs (load 6-9): min 14.37 vs 14.87 s (0.97), median pair 0.95, all pairs 0.92-0.97, RSS +3 MB; playCrowd CPU in one process, 6 pairs: min 0.83, median 0.84 (0.71-0.91), memory-actions 0.89 (without kernel reuse); forward micro 0.63 policy, 0.81 all outputs, 0.57 critic; sp, spe, threads 2 and memory-actions out.json equal | kept |

## Baseline (perf-rl 46d0bf5a, 3 runs each, single thread on cpu 0 or 1, machine load 3 to 13)

CPU seconds are the steady number; wall swings 25-40% with the load of other sessions, so A/B on CPU.

| Workload | Command (from src/typescript)                                                         | CPU s median (range)  | Wall s (range) | RSS MB | Fingerprint |
| -------- | ------------------------------------------------------------------------------------- | --------------------- | -------------- | ------ | ----------- |
| sp       | `selfPlay.ts --from founder:grazer --seed 1 --rounds 6` + COMMON + XH2, threads 1    | 23.19 (21.81-23.21)   | 26.2-36.4      | 176    | out.json sha 9acb1f4d3bad |
| spe      | as sp, `--rounds 4 --eval-every 2 --eval-seeds 8`                                     | 22.75 (22.61-23.78)   | 25.0-34.5      | 196    | 5c851d71a204 |
| ppo      | `rlBenchPpo.ts --only small,bigmany --iters 3` (threads 0)                             | 5.39 (5.17-5.64)      | 5.9-9.1        | 140    | 20bbf4a1, def7a1d3 |
| env      | `rlBench.ts --seeds 3 --reps 2` (all non-Founders envs, pool:39 and random)           | 12.72 (12.47-13.10)   | 15.1-18.6      | 206    | 3099102512 |
| es       | `rlBenchIter.ts --threads 1 --only small,crowd --iters 2`                              | 12.75 (12.70-12.86)   | 15.1-20.3      | 154    | fc3aea62, e9fc3740 |

COMMON and XH2 are the train.sh settings with `--threads 1`.
About 1.5 s of every run is node start and TypeScript stripping (5-8% of these short profiles, nothing in long runs).
Self-play split (wall, 6 rounds): play 12.3-15.6 s, learn 12.3-19.1 s, so the update is half of a one-thread round.
A real `--threads 2` run (t11-e6 C0-s1, last 100 rounds) spends 2.09 of 3.23 s per round in `learnSec`: the serial update is 65% of the wall while both helpers idle.

## Where the time goes (node --cpu-prof, self and inclusive time)

Grazer policy is [55, 12, 12, 4]; the critic is [56, 32, 1], so the critic is the larger net in the update.

Self-play round, XH2, threads 1 (29.1 s profile):

| Part                                                         | Share  |
| ------------------------------------------------------------ | ------ |
| PPO learn (`Ppo.learn` inclusive)                            | 46.4%  |
| of it `batchedGradients`: mlpBatch `backFirst` 16.8, `first` 14.1, `backDense` 5.4, `dense` 3.1, `SparseRows` 1.1 | 42.5% |
| of it loss, Adam, shuffle, `assertFinite` (0.6)              | about 3% |
| Play (`playCrowd` inclusive)                                  | 45.8%  |
| of it engine sense (`sensePhase`)                             | 18.4%  |
| of it JS policy forward per learner tick (`Mlp.forward` from playCrowd, crowdRollout.ts:231, :247) plus critic values (:316) | 12.1% |
| of it engine `finishTick` (step kernel, contacts, crowd)      | 7.8%   |
| of it engine brain kernel (frozen members and main bodies)    | 6.2%   |
| of it playCrowd self (rewards, noise, bookkeeping)            | 3.1%   |
| Node start, module compile                                    | 5.3%   |
| Garbage collector                                              | 0.8%   |
| Worker messaging (leaguePool, inline port at threads 1)       | under 1% |

RL-owned code is about 62% of the round, engine about 31%.

rlBenchPpo (backprop on named envs, 12.8 s): update 46.4% (mlpBatch 42%), rollouts 40.8% (engine episode 36.6%, JS policy forward 9.2%).

rlBench (env steps, 21.0 s): `runEpisode` 86%, engine step 72.9% (sense 42.9, finishTick 24.5, brain kernel 11.4, crowd rebuild 7.8), runEpisode self 3.5%, GC 2.1%.

rlBenchIter ES (35.9 s): episodes 90%, sense 54.9%, brain kernel 21.7%, finishTick 18.5%, `new Ecosystem` per episode 9.0% (of it the crowd and members WebAssembly instances 1.2%), ES noise `rng.normal` 1.7%, es.ts and rlPool under 1.5%.
ES and env steps are engine bound; the RL levers are in self-play and PPO.

## Harness

Scripts live in the session scratchpad `t11/p0/` (not tracked): `base.sh CODE_DIR OUT.jsonl [REPS] [WORKLOADS]` runs each workload through `bench.sh` and writes wall, CPU, RSS, fingerprint and the play/learn/eval split.
`agg.mjs FILE.cpuprofile [N]` prints self time by file and function and inclusive time by function; `callers.mjs FILE NAME [depth]` splits one function's time by caller chain.
Profile: `bench.sh 300 node --cpu-prof --cpu-prof-dir=DIR src/selfPlay.ts ...`, then `node agg.mjs DIR/*.cpuprofile 40`.
A/B: alternate A and B inside one `bench.sh` call, at least 5 pairs, compare CPU medians, check the fingerprint is unchanged.

Arena page (browser), to measure later outside bench.sh: `npm run build`, serve `dist/` with `npx vite preview` started on its own, drive `google-chrome --headless=new` over the DevTools protocol (puppeteer-core in a scratch dir).
Measure main-thread busy share and frame rate on the gallery and during a run (Performance.getMetrics, a trace of long tasks), time to the first preview clip, and ES or PPO seconds per iteration from the worker's progress messages.
The worker code path (ArenaRun, Trainer, BackpropTrainer, RlPool) is the same as `rlBenchIter --threads N` and `rlBenchPpo --threads N` in node, so headless node numbers stand in for it until then.

## Ideas, ranked (first list)

RL-owned:

| #   | Idea | Where | Mechanism | Exact? | Expected |
| --- | ---- | ----- | --------- | ------ | -------- |
| R1  | Critic update on a helper thread | ppo.ts:913-925, selfPlay.ts:369 | Policy and critic gradients only share obs and the minibatch order; run the critic's forward, backward and Adam on an idle helper (SharedArrayBuffer batch) while the main thread does the policy. Needs the KL stop and clip results passed per minibatch | yes | learn 1.4-1.6x at threads 2 (critic is the larger net) |
| R2  | WASM f64x2 kernel for MlpBatch | mlpBatch.ts:76, :130, :248, :272 | Two output columns per lane, mul then add (no FMA), same per-output order as now; layer 0 from transposed weights so a nonzero input updates a contiguous run | yes (wasm.md: f64 matches V8) | mlpBatch 1.5-2x, round 1.15-1.25x |
| R3  | Overlap learn of round k with play of round k+1 | selfPlay.ts:337, :369, leaguePool.ts:89-93 | Play the next worlds with the weights one update old while the main thread learns | no, one-update-stale behaviour change, needs Erik | wall up to 1.5x at threads 2 |
| R4  | Fuse policy and critic layer 0 and keep nonzero values in SparseRows | mlpBatch.ts:13, :76, ppo.ts:913-914 | One pass over each sample's nonzeros feeds both nets; values stored beside indices drop the scattered obs reads | yes | first and backFirst 1.1-1.3x |
| R5  | Batch the per-tick policy forward across a policy's bodies | crowdRollout.ts:226-248 | Four bodies per weight pass as in MlpBatch; noise draws stay in body order | yes | policy forward 1.3-1.8x, round 3-5% |
| R6  | Skip clipped samples in the batched policy backward | mlpBatch.ts:248, :272 | About 12% of samples have dLp 0 (clipFrac 0.11-0.15); drop their rows from the tiles | check signed zeros | policy backward up to 12% |
| R7  | Critic values at episode end through MlpBatch | crowdRollout.ts:316 | One batched forward per body instead of one Mlp.forward per sample | yes | play 1-3% |
| R8  | Longest-first world dispatch | leaguePool.ts:157 | Start the longest expected world first so the last world does not run alone on one helper | yes (results stay in job order) | play wall 5-15% at threads 2 |
| R9  | Reuse batch buffers across updates | ppo.ts:948-951 | MlpBatch, SparseRows and `order` are built per update; keep them sized to the largest batch | yes | learn 1-2%, less GC |
| R10 | `assertFinite` over rollout logp each learn | ppo.ts:775, resume.ts:4 | Check inside the batch copy loop instead of a separate pass | yes | 0.6% |
| R11 | Held-out check on persistent workers | selfPlay.ts:289, t11Bench.ts:153 | Spawns `threads` new workers per check | yes | only every 250 rounds, small |
| R12 | Std and eps per minibatch in lossAt | ppo.ts:881 | Scouts 01, 09: exp(logStd) once per minibatch, reuse eps | yes | under 1% |

Shared engine (mechanisms for perf2, not changed here):

| #   | Idea | Where | Mechanism | Expected |
| --- | ---- | ----- | --------- | -------- |
| E1  | Reuse an Ecosystem or its parts per episode | ecosystem.ts:226 | Construction is 9% of an ES iteration (short episodes); a reset keeps World, Contacts, MemberTable buffers | ES 1.05-1.1x |
| E2  | Keep crowd and members WebAssembly instances | crowdKernel.ts:39, membersKernel.ts:35 | One `new Instance` per episode; pass spare instances as SenseKernels already are | 1.2-1.8% of ES and env |
| E3  | Brain kernel reset zeroes all memory | brainKernel.ts:111 | Fill only the part the last episode used | about 1.5% of ES |
| E4  | Crowd grid rebuild per tick | crowd.ts:133 | 5.7-6.7% self in env and ES; incremental cell moves | env 1.03-1.05x |
| E5  | Sense phase | ecosystem.ts sensePhase, sense.wat | 18% of self-play, 43-55% of env and ES; already worked over in 164 ideas, see live-campaign.md | small |

Scouts' notes are in the session scratchpad (`t11/camp/scouts/01-12`); their GC ideas matter little (GC is 0.8-2.1% everywhere).

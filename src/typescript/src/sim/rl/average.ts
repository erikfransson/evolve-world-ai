import type { Learner } from "./env.ts";

// Weight mean of learners that share one body plan (iterate averaging: the checkpoints of a run walk around one basin). Returns a reason when the plans or genome lengths differ.
export function averageLearners(ls: readonly Learner[]): Learner | string {
  if (ls.length === 0) return "nothing to average";
  const p = JSON.stringify(ls[0]!.plan);
  for (const l of ls) {
    if (JSON.stringify(l.plan) !== p) return "the learners have different plans";
    if (l.genome.length !== ls[0]!.genome.length) return "the learners have different genome lengths";
  }
  const genome = new Float32Array(ls[0]!.genome.length);
  for (let i = 0; i < genome.length; i++) {
    let s = 0;
    for (const l of ls) s += l.genome[i]!;
    genome[i] = s / ls.length;
  }
  return { plan: ls[0]!.plan, genome };
}

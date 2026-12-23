// A reusable id -> slot table for LiveScene.push, in typed arrays: same answers as a Map<number, number> filled by
// `set(id, slot)` in slot order, with `take` as get-then-delete and `leftovers` as the Map's iteration of what is left.
export class IdSlots {
  private keys = new Uint32Array(0);
  private stamp = new Uint32Array(0); // an entry is live when its stamp equals gen, so a new fill needs no clearing
  private first = new Int32Array(0); // slot of the first set() of the id: where a Map keeps the key in its iteration order
  private last = new Int32Array(0); // slot of the latest set() (a Map's value), -1 once taken
  private home = new Int32Array(0); // table index of each slot's id
  private shift = 32;
  private gen = 0;
  private n = 0;

  // Empties the table and sizes it for n sets (at most half full).
  reset(n: number): void {
    let size = 16;
    while (size < 2 * n) size *= 2;
    if (size > this.keys.length) {
      this.keys = new Uint32Array(size);
      this.stamp = new Uint32Array(size);
      this.first = new Int32Array(size);
      this.last = new Int32Array(size);
      this.gen = 0;
    }
    if (n > this.home.length) this.home = new Int32Array(Math.max(n, 2 * this.home.length));
    this.shift = 32 - Math.log2(this.keys.length);
    if (++this.gen > 0xfffffffe) {
      this.stamp.fill(0);
      this.gen = 1;
    }
    this.n = 0;
  }

  private find(id: number): number {
    const mask = this.keys.length - 1;
    let i = Math.imul(id, 0x9e3779b1) >>> this.shift;
    while (this.stamp[i] === this.gen && this.keys[i] !== id) i = (i + 1) & mask;
    return i;
  }

  // Slots must be set in order 0, 1, 2, ... (at most n of them after reset(n)); ids are u32.
  set(id: number, slot: number): void {
    const i = this.find(id);
    if (this.stamp[i] === this.gen) this.last[i] = slot;
    else {
      this.stamp[i] = this.gen;
      this.keys[i] = id;
      this.first[i] = slot;
      this.last[i] = slot;
    }
    this.home[slot] = i;
    this.n = slot + 1;
  }

  // The slot of the latest set() of id, once: -1 when never set or already taken.
  take(id: number): number {
    const i = this.find(id);
    if (this.stamp[i] !== this.gen) return -1;
    const slot = this.last[i]!;
    this.last[i] = -1;
    return slot;
  }

  // Calls fn(id, slot) for each id set and not taken, in the order the ids were first set.
  leftovers(fn: (id: number, slot: number) => void): void {
    for (let s = 0; s < this.n; s++) {
      const i = this.home[s]!;
      if (this.first[i] === s && this.last[i]! >= 0) fn(this.keys[i]!, this.last[i]!);
    }
  }
}

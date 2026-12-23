import type { EcoCreature } from "./ecosystem.ts";
import type { CreatureState } from "./types.ts";

const START_CAPACITY = 64;

// The living creatures of an Ecosystem in list order, and every per-member column the hot loops read. admit and swapRemove are the only writers, so
// the columns cannot drift apart: entry i of each is about members[i]. It also holds the visit order, in which the members are handed to the kernels.
// Resident bodies: visitRows (row addresses, ascending, so the fill and step kernels read the rows front to back) and visitSelves (the member index of each).
// Other bodies: visit, in construction order (Creature.slot). No creature's result depends on this order.
export class MemberTable {
  readonly members: EcoCreature[] = [];
  readonly states: CreatureState[] = []; // states[i] is members[i].creature.state
  readonly byId = new Map<number, EcoCreature>();
  // Valid for the first members.length entries; the arrays are replaced when they fill up, so read them from the table, not from a copy held across an admit.
  kinds = new Int32Array(START_CAPACITY); // species of members[i]
  birthEnergies = new Float64Array(START_CAPACITY); // members[i].birth.energy, so the birth scan reads no creature object
  rowAt = new Int32Array(START_CAPACITY); // resident bodies: f64 index of members[i]'s row, so the hot loops read the rows, not the state objects
  readonly visit: EcoCreature[] = []; // the members in visit order, kept for bodies that are not resident (empty for resident ones)
  visitRows = new Int32Array(START_CAPACITY); // resident bodies: row addresses in visit order, ascending
  visitSelves = new Int32Array(START_CAPACITY); // resident bodies: the member index of visitRows[k]
  version = 0; // counts admit and swapRemove calls, so a grid of the members can tell it is still theirs
  private readonly resident: boolean;

  constructor(resident: boolean) { this.resident = resident; }

  get length(): number {
    return this.members.length;
  }

  // Adds m at the end of the member list and at its place in the visit order. Its species, birth energy and (resident) row are read from m now.
  admit(m: EcoCreature): void {
    const i = this.members.length;
    this.version++;
    if (i === this.kinds.length) this.growColumns();
    m.index = i;
    this.members.push(m);
    this.states.push(m.creature.state);
    this.kinds[i] = m.species;
    this.birthEnergies[i] = m.birth.energy;
    this.byId.set(m.id, m);
    if (this.resident) {
      const r = m.creature.resident!;
      this.rowAt[i] = r.o;
      const at = i === 0 || this.visitRows[i - 1]! < r.ptr ? i : this.rowPosition(r.ptr, i);
      this.visitRows.copyWithin(at + 1, at, i); // O(n) in the members behind the new row: a typed-array move, a few microseconds at 5,000
      this.visitSelves.copyWithin(at + 1, at, i);
      this.visitRows[at] = r.ptr;
      this.visitSelves[at] = i;
    } else {
      const slot = m.creature.slot, n = this.visit.length;
      this.visit.splice(n === 0 || this.visit[n - 1]!.creature.slot < slot ? n : this.slotPosition(slot), 0, m);
    }
  }

  // Removes members[i] by moving the last member into its place; returns the removed one.
  swapRemove(i: number): EcoCreature {
    const m = this.members[i]!;
    this.version++;
    const last = this.members.length - 1;
    const moved = this.members[last]!;
    this.members[i] = moved;
    moved.index = i;
    if (this.resident) {
      const at = this.rowPosition(m.creature.resident!.ptr, last + 1);
      this.visitRows.copyWithin(at, at + 1, last + 1);
      this.visitSelves.copyWithin(at, at + 1, last + 1);
      this.rowAt[i] = this.rowAt[last]!;
      if (moved !== m) this.visitSelves[this.rowPosition(moved.creature.resident!.ptr, last)] = i; // the member that took m's place in the list
    } else this.visit.splice(this.slotPosition(m.creature.slot), 1);
    this.states[i] = this.states[last]!;
    this.kinds[i] = this.kinds[last]!;
    this.birthEnergies[i] = this.birthEnergies[last]!;
    this.members.pop();
    this.states.pop();
    this.byId.delete(m.id);
    return m;
  }

  // Where the row at this address sits (or would sit) among the first n entries of visitRows.
  private rowPosition(ptr: number, n: number): number {
    const rows = this.visitRows;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]! < ptr) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Where a creature with this construction slot sits (or would sit) in visit.
  private slotPosition(slot: number): number {
    let lo = 0;
    let hi = this.visit.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.visit[mid]!.creature.slot < slot) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private growColumns(): void {
    const size = 2 * this.kinds.length;
    const grown = <T extends Int32Array | Float64Array>(a: T): T => {
      const b = new (a.constructor as new (n: number) => T)(size);
      b.set(a);
      return b;
    };
    this.kinds = grown(this.kinds);
    this.birthEnergies = grown(this.birthEnergies);
    this.rowAt = grown(this.rowAt);
    this.visitRows = grown(this.visitRows);
    this.visitSelves = grown(this.visitSelves);
  }
}

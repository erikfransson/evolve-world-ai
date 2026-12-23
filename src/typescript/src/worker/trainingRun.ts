import { Pacer, gentleController } from "./pacer.ts";
import type { DutyController } from "./pacer.ts";

// A setting from the page kept within its range, so a bad message cannot stall or blow up training.
export const clamp = (v: unknown, lo: number, hi: number, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

// What the Arena's and the Self-play tab's training runs share: pause, stop and Gentle on CPU, which take effect between steps.
export abstract class TrainingRun {
  protected stopped = false;
  private gate: { wait: Promise<void>; open: () => void } | null = null; // set while paused
  private readonly pacer = new Pacer();
  private gentle: DutyController | null = null; // set while Gentle on CPU is on
  private stepBegan = 0;

  abstract run(): Promise<void>;

  protected get paused(): boolean {
    return this.gate !== null;
  }

  pause(): void {
    if (this.gate || this.stopped) return;
    let open = (): void => {};
    const wait = new Promise<void>((done) => (open = done));
    this.gate = { wait, open };
  }

  resume(): void {
    this.gate?.open();
    this.gate = null;
  }

  // Ends the run at its next check. A paused run is resumed so that it can end.
  stop(): void {
    this.stopped = true;
    this.resume();
  }

  setGentle(on: boolean): void {
    this.gentle = on ? (this.gentle ?? gentleController()) : null;
  }

  // Waits out a pause; false when the run was stopped.
  protected async mayGoOn(): Promise<boolean> {
    await this.gate?.wait;
    return !this.stopped;
  }

  protected beginStep(): void {
    this.pacer.began();
    this.stepBegan = performance.now();
  }

  // The turn after a step that lets messages in. With Gentle on CPU it also idles, after `leftover`, the step's work still running elsewhere.
  protected async rest(leftover: () => Promise<void>): Promise<void> {
    const gentle = this.gentle;
    if (gentle) {
      await leftover();
      this.pacer.finished(this.stepBegan, gentle.duty());
    }
    await new Promise((done) => setTimeout(done, gentle ? this.pacer.wait() : 0));
  }
}

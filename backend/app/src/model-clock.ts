export class ModelClock {
  private anchorModel: number;
  private anchorWall: number | undefined;
  private playbackRate = 1;

  constructor(start: number, private readonly end: number, now: number) {
    this.anchorModel = start;
    this.anchorWall = now;
  }

  get rate(): number {
    return this.playbackRate;
  }

  at(now: number): number {
    if (this.anchorWall === undefined) {
      return this.anchorModel;
    }
    return Math.min(this.end, this.anchorModel + (now - this.anchorWall) * this.rate);
  }

  pause(now: number): void {
    this.anchorModel = this.at(now);
    this.anchorWall = undefined;
  }

  resume(now: number): void {
    this.anchorWall ??= now;
  }

  setRate(rate: number, now: number): void {
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new RangeError("Playback rate must be positive and finite");
    }
    this.anchorModel = this.at(now);
    if (this.anchorWall !== undefined) {
      this.anchorWall = now;
    }
    this.playbackRate = rate;
  }
}

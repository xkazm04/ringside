export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock tests move by hand. */
export class FakeClock implements Clock {
  #t: number;
  constructor(iso: string) {
    this.#t = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.#t);
  }
  set(iso: string): void {
    this.#t = Date.parse(iso);
  }
  advanceMinutes(m: number): void {
    this.#t += m * 60_000;
  }
}

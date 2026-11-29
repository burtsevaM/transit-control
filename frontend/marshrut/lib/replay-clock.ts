export type ReplayClock = { second: number; at: number; rate: number; playing: boolean; limit: number };

export function replaySecond(clock: ReplayClock, now: number) {
  const elapsed = clock.playing ? Math.max(0, now - clock.at) / 1000 * clock.rate : 0;
  return Math.min(clock.limit, clock.second + elapsed);
}

export function resumeSecond(second: number, playing: boolean, rate: number, savedAt: number, now: number, limit: number) {
  return replaySecond({ second, at: savedAt, rate, playing, limit }, now);
}

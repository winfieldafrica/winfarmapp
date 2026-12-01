/** Injected clock so tests can move time (lockout windows, token expiry, invitation expiry). */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

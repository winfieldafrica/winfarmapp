/** Nest injection tokens (explicit @Inject everywhere: no reliance on emitted decorator metadata). */
export const API_CONFIG = Symbol('API_CONFIG');
export const RATE_LIMITER = Symbol('RATE_LIMITER');
export const MAILER = Symbol('MAILER');
export const CLOCK = Symbol('CLOCK');
export const BREACHED = Symbol('BREACHED');

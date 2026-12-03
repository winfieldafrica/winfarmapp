/**
 * Pure rules engine (addendum §B, master prompt rule 5).
 * No I/O, no clock access, no randomness: time is always passed in. Enforced by eslint.config.js.
 */
export const RULES_PACKAGE_VERSION = '0.1.0';
export * from './schedule.js';

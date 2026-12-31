// The Worker's entry. Only handlers may be exported from it: the Workers runtime refuses to start a main module that
// also exports plain values, as worker.ts does for its unit tests.
export { default } from './worker.js';

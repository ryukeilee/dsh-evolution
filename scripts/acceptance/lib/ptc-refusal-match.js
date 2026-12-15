/**
 * The acceptance probes inspect rendered error text instead of the structured
 * result object. They must apply the same confirmed whole-message shapes as
 * the shipped runtime predicate, so this is a direct re-export of that single
 * rule rather than a second pattern.
 */
export { isPtcDirectCallRefusalMessage as isPtcDirectCallRefusalText } from '../../../lib/ptc-transport.js';

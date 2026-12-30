/**
 * Shared foundation barrel for the novel-workshop plugin.
 *
 * The two legacy skills wrote the same project files and compared the same
 * digests, so their foundation layer is one implementation, living in this
 * package's `src/lib/`. Both domain trees import it: modules under
 * `src/runtime/`, `src/commands/` and `src/tools/` through `../lib/dsh.js`,
 * modules inside `src/story-bible/` and its subpackages through
 * `../../lib/dsh.js`.
 *
 * Two sibling imports are deliberate exceptions and must not be routed here:
 *
 * - `src/runtime/hashing.js` carries the creator-side semantics (`sha256Text`
 *   with the `sha256:` prefix, plus `sha256Hex`), which differ from
 *   `lib/hashing.js` where `sha256Text` returns bare hex;
 * - `src/runtime/serialization.js` carries the creator-side stable-JSON rules.
 *
 * `canonicalJson`, `digestJson`, `formatFloat`, `formatInt`, `quoteString` and
 * `JsonSyntaxError` are intentionally NOT re-exported: `python-json.js` and
 * `json.js` both define them, and a star re-export of two modules sharing a name
 * is a load-time error in ESM. Callers that need canonical JSON use
 * `jsonDumps(value, { sortKeys: true, indent: null, separators: [',', ':'] })`.
 *
 * `src/` is the only source tree. Nothing regenerates it: the
 * `tools/assemble-workshop.mjs` generator referenced by older revisions of this
 * comment was never shipped, and the copies of this file that used to sit under
 * `assets/` were deleted. `assets/` holds only the artifacts that do not take
 * part in a build — the hand-written Remote contract
 * (`assets/typert-host.js`), the strict codec schema (`assets/wire-schema.js`),
 * the SillyTavern field catalogs (`assets/compat/*.json`) and the compat brief.
 * Do not reintroduce a copy of this file under `assets/`; the two would drift
 * and the stale one would look just as authoritative.
 *
 * @module lib/dsh
 */

export * from './python-json.js'
export * from './json.js'
export * from './hashing.js'
export * from './fsx.js'
export * from './paths.js'
export * from './errors.js'
export * from './diagnostics.js'
export * from './fixtures.js'
export * from './testkit.js'
export * from '../toolkit.js'

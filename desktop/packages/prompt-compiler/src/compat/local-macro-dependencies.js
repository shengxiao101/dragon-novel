// One scope per render, following the evaluator's actual execution order,
// including enabled entries that write variables without emitting a message.
// No values, seeds or environment variables are retained between requests.
export function createLocalDependencies() {
  const assigned = new Set()
  let constant = true
  return {
    begin() { constant = true },
    get constant() { return constant },
    observe(head, key) {
      if (head === 'setvar' && key) {
        if (constant) assigned.add(key)
        else assigned.delete(key)
        return
      }
      if (head === 'getvar' && assigned.has(key)) return
      if (['flushvar', 'addvar', 'incvar', 'decvar'].includes(head)) assigned.delete(key)
      // Unknown reads, runtime macros and computations also taint any
      // later assignment in this entry (including nested macro passes).
      constant = false
    },
  }
}

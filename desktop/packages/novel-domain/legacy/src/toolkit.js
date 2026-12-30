/**
 * Tool definition helpers for plugins that must not import any `@deepseek-ai/*`
 * value at runtime.
 *
 * A tool definition the harness registry accepts has exactly these model-facing
 * fields (`name`, `description`, `parameters` as raw JSON Schema) plus an
 * `output` contract and an `execute` body. The shipped `defineTool` helper adds
 * argument validation on top of that contract; this module provides the same
 * guarantee inside the plugin so the package stays installable even where a
 * value import of `@deepseek-ai/dsh-tools` cannot be resolved.
 *
 * Validation failures become a rejected execution (`isError`) carrying the
 * path-qualified violations, which is what a model needs in order to correct
 * its own call.
 *
 * @module toolkit
 */

/** Raised when model-supplied arguments violate the declared parameter schema. */
export class ToolArgsError extends Error {
  /**
   * @param {string[]} violations - path-qualified violations, in schema-walk order.
   */
  constructor(violations) {
    super(`工具参数不合法：${violations.join('；')}`)
    this.name = 'ToolArgsError'
    this.code = 'TOOL_ARGS_INVALID'
    this.violations = violations
  }
}

/**
 * @typedef {object} ParameterProperty
 * @property {'string'|'number'|'integer'|'boolean'|'object'|'array'} type - declared JSON type.
 * @property {string} [description] - model-facing explanation.
 * @property {readonly string[]} [enum] - allowed literal values.
 * @property {ParameterProperty} [items] - element schema for `array`.
 * @property {Record<string, ParameterProperty>} [properties] - declared keys for `object`;
 *   omitting it means "any object", and `additionalProperties: false` then only has an
 *   effect once `properties` is present.
 * @property {boolean} [additionalProperties] - `object` only: `true` accepts undeclared
 *   keys, `false` rejects them (the default once `properties` is declared).
 * @property {boolean} [required] - whether the call must supply this property.
 */

/**
 * @typedef {object} ToolOptions
 * @property {string} name - unique tool name.
 * @property {string} description - model-facing description.
 * @property {Record<string, ParameterProperty>} parameters - per-property parameter specs.
 * @property {{schema: object, render: (args: object, value: unknown) => {type: 'text', text: string}[]}} output - canonical output contract.
 * @property {boolean | ((args: object) => boolean)} [isConcurrencySafe] - overlap permission; defaults to exclusive.
 * @property {(args: object, exec: object) => Promise<unknown>} execute - tool body returning the declared canonical value.
 */

/**
 * Build one registry-ready tool definition.
 *
 * Contract: the returned object validates its own arguments before `execute`
 * runs, so a malformed call never reaches the tool body; the declared
 * `output.render` is the only projection onto model-facing text.
 *
 * @param {ToolOptions} options - tool definition.
 * @returns {object} a definition accepted by `ctx.tools.register`.
 */
export function defineTool(options) {
  const properties = options.parameters ?? {}
  return {
    name: options.name,
    description: options.description,
    parameters: toJsonSchema(properties),
    output: options.output,
    isConcurrencySafe:
      typeof options.isConcurrencySafe === 'function'
        ? options.isConcurrencySafe
        : () => options.isConcurrencySafe === true,
    async execute(args, exec) {
      const violations = validateArgs(properties, args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      return options.execute(args, exec)
    },
  }
}

/**
 * Project the per-property parameter specs onto the raw JSON Schema the registry
 * sends to the model.
 * @param {Record<string, ParameterProperty>} properties - parameter specs.
 * @returns {{type: 'object', properties: Record<string, object>, additionalProperties: boolean, required: string[]}} JSON Schema.
 */
export function toJsonSchema(properties) {
  const schemaProperties = {}
  const required = []
  for (const [key, spec] of Object.entries(properties)) {
    schemaProperties[key] = propertySchema(spec)
    if (spec.required === true) required.push(key)
  }
  return { type: 'object', properties: schemaProperties, additionalProperties: false, required }
}

/**
 * Project one property spec, dropping annotation-only `required`.
 *
 * An `object` spec **without** a `properties` map means "any object": that is
 * what the declaration says and what callers pass. Defaulting it to
 * `additionalProperties: false` produced `{properties: {}, additionalProperties:
 * false}` — a schema that accepts **only the empty object**, which removed the
 * payload entry point from the model-visible schema. The harness rejects an
 * undeclared key under `additionalProperties: false`
 * (`packages/core/tools/src/json-schema.ts`), so a compatibility query such as
 * `preset.classify` could not be called with a preset at all.
 *
 * @param {ParameterProperty} spec - property spec.
 * @returns {object} JSON Schema node.
 */
function propertySchema(spec) {
  const node = { type: spec.type }
  if (spec.description !== undefined) node.description = spec.description
  if (spec.enum !== undefined) node.enum = [...spec.enum]
  if (spec.type === 'array') node.items = spec.items === undefined ? {} : propertySchema(spec.items)
  if (spec.type === 'object') {
    if (spec.properties === undefined) {
      // 没有声明 properties 的 object 型参数语义就是「任意对象」。
      // 默认 false 会生成「只接受空对象」的 schema，等于把载荷入口从模型可见的
      // schema 里删掉；要收紧必须显式写 additionalProperties: false。
      node.additionalProperties = spec.additionalProperties !== false
    } else {
      node.properties = toJsonSchema(spec.properties).properties
      node.additionalProperties = spec.additionalProperties === true
    }
  }
  return node
}

/**
 * Validate model-supplied arguments against the declared parameter specs.
 * @param {Record<string, ParameterProperty>} properties - parameter specs.
 * @param {unknown} args - candidate arguments, however malformed.
 * @returns {string[]} path-qualified violations; an empty array means valid.
 */
export function validateArgs(properties, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return ['参数根必须是对象']
  }
  const violations = []
  for (const [key, spec] of Object.entries(properties)) {
    const value = args[key]
    if (value === undefined) {
      if (spec.required === true) violations.push(`${key} 是必填参数`)
      continue
    }
    violations.push(...violationsOf(key, spec, value))
  }
  for (const key of Object.keys(args)) {
    if (!(key in properties)) violations.push(`${key} 不是已声明的参数`)
  }
  return violations
}

/**
 * Validate one supplied value against its spec.
 * @param {string} path - property path used in the violation text.
 * @param {ParameterProperty} spec - property spec.
 * @param {unknown} value - supplied value.
 * @returns {string[]} violations.
 */
function violationsOf(path, spec, value) {
  const violations = []
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') return [`${path} 必须是字符串`]
      if (spec.enum !== undefined && !spec.enum.includes(value)) {
        violations.push(`${path} 必须是下列之一：${spec.enum.join(', ')}`)
      }
      return violations
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return [`${path} 必须是有限数字`]
      return violations
    case 'integer':
      if (!Number.isInteger(value)) return [`${path} 必须是整数`]
      return violations
    case 'boolean':
      if (typeof value !== 'boolean') return [`${path} 必须是布尔值`]
      return violations
    case 'array':
      if (!Array.isArray(value)) return [`${path} 必须是数组`]
      if (spec.items !== undefined) {
        value.forEach((item, index) => {
          violations.push(...violationsOf(`${path}[${index}]`, spec.items, item))
        })
      }
      return violations
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return [`${path} 必须是对象`]
      }
      if (spec.properties !== undefined) {
        for (const [key, child] of Object.entries(spec.properties)) {
          const childValue = value[key]
          if (childValue === undefined) {
            if (child.required === true) violations.push(`${path}.${key} 是必填参数`)
            continue
          }
          violations.push(...violationsOf(`${path}.${key}`, child, childValue))
        }
        // 声明了 properties 的 object 默认收紧（与 propertySchema 生成的
        // additionalProperties: false 一致）。少了这一条，插件侧校验比模型看到的
        // schema 宽松，模型照 schema 写、本地却放行，两边对「合法调用」的定义就不一样。
        if (spec.additionalProperties !== true) {
          for (const key of Object.keys(value)) {
            if (!Object.hasOwn(spec.properties, key)) violations.push(`${path}.${key} 不是已声明的参数`)
          }
        }
      }
      return violations
    }
    default:
      return [`${path} 的声明类型不受支持：${String(spec.type)}`]
  }
}

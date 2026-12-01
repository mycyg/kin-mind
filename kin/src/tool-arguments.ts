/** Core publishes full JSON Schema; validate it without coercing arguments or changing open-object contracts. */
import { Ajv, type ValidateFunction } from 'ajv'
import { ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools'

const validator = new Ajv({ allErrors: true, strict: false, coerceTypes: false, useDefaults: false, removeAdditional: false })
const compiledByRef = new WeakMap<object, ValidateFunction>()
const compiledByKey = new Map<string, ValidateFunction>()
const MAX_COMPILED_SCHEMAS = 256

/** Compile and cache Ajv validators per schema object (and bounded serialized fallback). */
export function compileToolSchema(schema: Record<string, unknown>): ValidateFunction {
  const byRef = compiledByRef.get(schema)
  if (byRef) return byRef
  const key = JSON.stringify(schema)
  const byKey = compiledByKey.get(key)
  if (byKey) {
    compiledByRef.set(schema, byKey)
    return byKey
  }
  const fn = validator.compile(schema)
  compiledByRef.set(schema, fn)
  if (compiledByKey.size >= MAX_COMPILED_SCHEMAS) {
    const oldest = compiledByKey.keys().next().value
    if (oldest !== undefined) compiledByKey.delete(oldest)
  }
  compiledByKey.set(key, fn)
  return fn
}

export function checkedToolCall<T>(schema: Record<string, unknown>, args: unknown, invoke: () => Promise<T>): Promise<T> {
  const validate = compileToolSchema(schema)
  if (!validate(args)) throw new ToolArgsError((validate.errors ?? []).map(error => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`))
  return invoke()
}

/** Validate before the MCP bridge can normalize a non-object argument to an empty object. */
export function checkedTool(definition: ToolDefinition): ToolDefinition {
  return { ...definition, execute: (args, execution) => checkedToolCall(definition.parameters, args, () => definition.execute(args, execution)) }
}

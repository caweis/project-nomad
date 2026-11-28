import type vine from '@vinejs/vine'
import { VineNumber, VineString } from '@vinejs/vine'

export interface Schema {
  type?: string | string[]
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
  enum?: (string | number | boolean | null)[]
  const?: string
  format?: string
  pattern?: string
  description?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  contentMediaType?: string
  contentSchema?: Schema
}

export type Validator = Pick<ReturnType<typeof vine.compile>, 'toJSON'>
type Compiled = ReturnType<Validator['toJSON']>
type Field = Compiled['schema']['schema']

export const string: Schema = { type: 'string' }
export const boolean: Schema = { type: 'boolean' }
export const binary: Schema = { type: 'string', format: 'binary' }

export function object(
  properties: Record<string, Schema>,
  required = Object.keys(properties)
): Schema {
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

export function array(items: Schema): Schema {
  return { type: 'array', items }
}

// Vine 3 exports its compiled input tree and rule references through toJSON().
// Only project the structural fields and rule options used by NOMAD. Never
// serialize the rule functions, transformation callbacks, or application data.
export function inputSchema(source: Validator | Schema): Schema {
  if (!('toJSON' in source)) return source
  const { schema, refs } = source.toJSON()
  return fieldSchema(schema.schema, refs)
}

function fieldSchema(field: Field, refs: Compiled['refs']): Schema {
  let schema: Schema
  if (field.type === 'object') {
    if (field.groups.length)
      throw new Error('OpenAPI needs a schema for conditional Vine object groups')
    const properties: Record<string, Schema> = {}
    const required: string[] = []
    for (const child of field.properties) {
      properties[child.fieldName] = fieldSchema(child, refs)
      if (!('isOptional' in child) || !child.isOptional) required.push(child.fieldName)
    }
    schema = object(properties, required)
  } else if (field.type === 'array') {
    schema = array(fieldSchema(field.each, refs))
  } else if (field.type === 'literal' && 'subtype' in field) {
    switch (field.subtype) {
      case 'enum':
      case 'any':
        schema = {}
        break
      case 'date':
        schema = { type: 'string', format: 'date' }
        break
      case 'string':
      case 'boolean':
      case 'number':
        schema = { type: field.subtype }
        break
      default:
        throw new Error(`Unsupported Vine field in OpenAPI: ${field.subtype}`)
    }
  } else {
    throw new Error(`Unsupported Vine node in OpenAPI: ${field.type}`)
  }

  for (const { ruleFnId } of field.validations) {
    const rule = refs[ruleFnId]
    if (typeof rule === 'function') continue
    const opts = rule.options
    if (rule.validator === VineNumber.rules.withoutDecimals().rule.validator)
      schema.type = 'integer'
    if (Array.isArray(opts?.choices)) {
      schema.enum = [...opts.choices]
      if (opts.choices.every((choice: unknown) => typeof choice === 'string'))
        schema.type = 'string'
    }
    if (typeof opts?.min === 'number') {
      if (schema.type === 'number' || schema.type === 'integer') schema.minimum = opts.min
      if (schema.type === 'string') schema.minLength = opts.min
      if (schema.type === 'array') schema.minItems = opts.min
    }
    if (typeof opts?.max === 'number') {
      if (schema.type === 'number' || schema.type === 'integer') schema.maximum = opts.max
      if (schema.type === 'string') schema.maxLength = opts.max
      if (schema.type === 'array') schema.maxItems = opts.max
    }
    if (opts instanceof RegExp && !opts.flags) schema.pattern = opts.source
    if (rule.validator === VineString.rules.email().rule.validator) schema.format = 'email'
    // Vine 3's positive() accepts zero.
    if (rule.validator === VineNumber.rules.positive().rule.validator) {
      schema.minimum = Math.max(schema.minimum ?? 0, 0)
    }
  }
  if (field.allowNull && typeof schema.type === 'string') {
    schema.type = [schema.type, 'null']
    if (schema.enum) schema.enum.push(null)
  }
  return schema
}

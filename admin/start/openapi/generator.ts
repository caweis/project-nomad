import { STATUS_CODES } from 'node:http'
import app from '@adonisjs/core/services/app'
import router from '@adonisjs/core/services/router'
import { SystemService } from '#services/system_service'
import { health, json, operations, type OperationDoc, type ResponseDoc } from './operations.js'
import { inputSchema, object, string, type Schema } from './schema.js'

type Route = ReturnType<typeof router.toJSON>['root'][number]
type Content = NonNullable<ResponseDoc['content']>
interface Parameter {
  name: string
  in: 'path' | 'query'
  required: boolean
  schema: Schema
}
interface Operation {
  'operationId': string
  'summary': string
  'tags': string[]
  'description'?: string
  'parameters'?: Parameter[]
  'requestBody'?: { required: boolean; content: Content }
  'responses': Record<string, ResponseDoc>
  'x-local-network-only'?: true
}

function descriptor(route: Route): OperationDoc | undefined {
  if (route.pattern === '/api/health') return health
  if (typeof route.handler === 'function' || !Array.isArray(route.handler.reference)) return
  const [controller, action] = route.handler.reference
  const doc = operations[controller.name]?.[action]
  return typeof doc === 'string' ? { summary: doc } : doc
}

function operation(route: Route, path: string, method: string, doc: OperationDoc): Operation {
  const result: Operation = {
    operationId: method + '_' + path.slice(1).replace(/\//g, '_').replace(/[{}]/g, ''),
    summary: doc.summary,
    tags: [path.split('/')[2]],
    responses: { ...(doc.responses ?? { 200: json('Successful response') }) },
  }
  if (doc.description) result.description = doc.description
  for (const status of doc.errors ?? []) {
    result.responses[status] = json(STATUS_CODES[status] ?? 'Request failed')
  }
  if ([...route.middleware.all()].some((middleware) => middleware.name === 'localNetworkOnly')) {
    result['x-local-network-only'] = true
    result.description = [
      result.description,
      'Requires a connection from the appliance or its local network.',
    ]
      .filter(Boolean)
      .join('\n\n')
    result.responses[403] = json(
      doc.errors?.includes(403)
        ? 'Outside the local network or unavailable for this resource'
        : 'Outside the local network'
    )
  }

  const schema = doc.input ? inputSchema(doc.input) : undefined
  // Adonis validators sometimes receive route params and query fields in the
  // same object. Only the params wrapper belongs to the URL path.
  const { params, ...fields } = schema?.properties ?? {}
  Object.assign(fields, doc.extraInput)
  const required = (schema?.required ?? []).filter((key) => key !== 'params')
  const parameters: Parameter[] = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: params?.properties?.[name] ?? doc.params?.[name] ?? string,
  }))
  const content: Content = {}
  if (method === 'get') {
    for (const [name, field] of Object.entries(fields)) {
      parameters.push({ name, in: 'query', required: required.includes(name), schema: field })
    }
  } else if (Object.keys(fields).length) {
    content['application/json'] = { schema: object(fields, required) }
  }
  if (doc.multipart) content['multipart/form-data'] = { schema: doc.multipart }
  if (Object.keys(content).length) {
    result.requestBody = {
      required: required.length > 0 || !!doc.multipart?.required?.length,
      content,
    }
  }
  if (parameters.length) result.parameters = parameters
  return result
}

function generate() {
  const paths: Record<string, Record<string, Operation>> = {}
  const tags = new Set<string>()
  for (const route of router.toJSON().root) {
    if (!route.pattern.startsWith('/api/') || route.pattern === '/api/openapi.json') continue
    const doc = descriptor(route)
    // The route coverage test requires an entry for every application API.
    if (!doc) continue
    const path = route.pattern.replace(/:(\w+)/g, '{$1}')
    for (const verb of route.methods) {
      if (verb === 'HEAD' || verb === 'OPTIONS') continue
      const method = verb.toLowerCase()
      const entry = operation(route, path, method, doc)
      paths[path] ??= {}
      paths[path][method] = entry
      tags.add(entry.tags[0])
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Project NOMAD Admin API',
      version: app.inProduction ? SystemService.getAppVersion() : 'dev',
      description:
        'HTTP operations on this appliance. Some operations require a local network connection, as indicated in their descriptions.',
    },
    servers: [{ url: '/', description: 'This appliance' }],
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
  }
}

let cached: ReturnType<typeof generate> | undefined
export function buildOpenApiDocument() {
  return (cached ??= generate())
}

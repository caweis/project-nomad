import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from '@japa/runner'
import server from '@adonisjs/core/services/server'
import router from '@adonisjs/core/services/router'
import { SETTINGS_KEYS } from '../../constants/kv_store.js'

function get(path: string) {
  const address = server.getNodeServer()?.address()
  assert.ok(address && typeof address === 'object', 'the functional HTTP server must be listening')
  return fetch(`http://127.0.0.1:${address.port}${path}`)
}

async function getDocument() {
  const response = await get('/api/openapi.json')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  return JSON.parse(await response.text())
}

test.group('Offline API reference', () => {
  test('documents exactly the registered API methods with unique operation IDs and required path parameters', async () => {
    const doc = await getDocument()
    assert.equal(doc.openapi, '3.1.0')
    assert.equal(doc.servers[0].url, '/')
    assert.ok(doc.info.version)
    const actual = new Set<string>()
    const ids = new Set<string>()
    for (const path of Object.keys(doc.paths)) {
      for (const method of Object.keys(doc.paths[path])) {
        const operation = doc.paths[path][method]
        actual.add(`${method.toUpperCase()} ${path}`)
        assert.ok(
          operation.summary && operation.tags.length && Object.keys(operation.responses).length
        )
        assert.ok(operation.operationId && !ids.has(operation.operationId))
        ids.add(operation.operationId)
        for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
          assert.ok(
            operation.parameters.some(
              (p: { in: string; name: string; required: boolean }) =>
                p.in === 'path' && p.name === name && p.required
            )
          )
        }
      }
    }
    const expected = router
      .toJSON()
      .root.filter((r) => r.pattern.startsWith('/api/') && r.pattern !== '/api/openapi.json')
      .flatMap((r) =>
        r.methods
          .filter((m) => !['HEAD', 'OPTIONS'].includes(m))
          .map((m) => m + ' ' + r.pattern.replace(/:(\w+)/g, '{$1}'))
      )
    assert.deepEqual(actual, new Set(expected))
  })

  test('uses the fork validators for nested fields, optionality, enums, and bounds', async () => {
    const { paths } = await getDocument()
    const session = paths['/api/chat/sessions'].post.requestBody.content['application/json'].schema
    assert.deepEqual(session.required, ['title'])
    assert.equal(session.properties.title.maxLength, 200)
    const estimate =
      paths['/api/rag/estimate-batch'].post.requestBody.content['application/json'].schema
    assert.equal(estimate.properties.files.maxItems, 500)
    assert.deepEqual(estimate.properties.files.items.required, ['filename', 'sizeBytes'])
    const country = paths['/api/maps/extract'].post.requestBody.content['application/json'].schema
    assert.equal(country.properties.maxzoom.type, 'integer')
    assert.equal(country.properties.maxzoom.maximum, 15)
    assert.equal(country.properties.estimatedBytes.type, 'integer')
    assert.equal(country.properties.estimatedBytes.minimum, 0)
    assert.ok(paths['/api/maps/extract-preflight'].post.responses['504'])
    assert.ok(!paths['/api/maps/extract-preflight'].post.responses['408'])
    const catalog = paths['/api/zim/list-remote'].get.parameters
    assert.equal(catalog.find((p: { name: string }) => p.name === 'count').schema.maximum, 100)
    assert.deepEqual(paths['/api/system/settings'].get.parameters[0].schema.enum, SETTINGS_KEYS)
    const patch =
      paths['/api/maps/markers/{id}'].patch.requestBody.content['application/json'].schema
    assert.ok(!patch.required?.length)
    assert.equal(patch.properties.notes.maxLength, 500)
    assert.deepEqual(patch.properties.notes.type, ['string', 'null'])
    const browse = paths['/api/zim/custom-libraries/{id}/browse'].get.parameters
    assert.deepEqual(
      browse.map((p: { name: string; in: string }) => [p.in, p.name]),
      [
        ['path', 'id'],
        ['query', 'path'],
      ]
    )
    assert.equal(browse[0].schema.minimum, 1)
  })

  test('describes JSON, multipart uploads, streaming and binary downloads', async () => {
    const { paths } = await getDocument()
    const chat = paths['/api/ollama/chat'].post
    assert.ok(chat.requestBody.content['application/json'].schema.properties.think)
    const form = chat.requestBody.content['multipart/form-data'].schema
    assert.deepEqual(form.required, ['payload', 'images'])
    assert.equal(form.properties.payload.type, 'string')
    assert.equal(form.properties.images.items.format, 'binary')
    assert.ok(chat.responses['200'].content['text/event-stream'])
    assert.ok(chat.responses['200'].content['application/json'])
    const rag = paths['/api/rag/upload'].post
    assert.equal(
      rag.requestBody.content['multipart/form-data'].schema.properties.file.format,
      'binary'
    )
    assert.ok(rag.responses['202'])
    assert.ok(!rag.responses['200'])
    const workshop =
      paths['/api/workshop/upload'].post.requestBody.content['multipart/form-data'].schema
    assert.equal(workshop.properties.files.items.format, 'binary')
    const image = paths['/api/workshop/files/{id}/thumbnail-upload'].post
    assert.equal(
      image.requestBody.content['multipart/form-data'].schema.properties.thumbnail.format,
      'binary'
    )
    assert.ok(
      paths['/api/workshop/files/{id}/pdf-page/{page}'].get.responses['200'].content['image/png']
    )
  })

  test('documents the serialized chat session and its actual success statuses', async () => {
    const { paths } = await getDocument()
    const create = paths['/api/chat/sessions'].post.responses
    const fields = create['201'].content['application/json'].schema.properties
    assert.equal(fields.id.type, 'string')
    assert.equal(fields.timestamp.format, 'date-time')
    assert.ok(!fields.created_at && !create['200'])
    const remove = paths['/api/chat/sessions/{id}'].delete.responses
    assert.ok(remove['204'])
    assert.ok(!remove['204'].content)
    const health = await get('/api/health')
    assert.deepEqual(await health.json(), { status: 'ok' })
    assert.equal(
      paths['/api/health'].get.responses['200'].content['application/json'].schema.properties.status
        .const,
      'ok'
    )
  })

  test('marks local-network operations from their middleware and keeps public reads and DB writes available', async () => {
    const { paths } = await getDocument()
    for (const route of router.toJSON().root) {
      if (!route.pattern.startsWith('/api/') || route.pattern === '/api/openapi.json') continue
      const path = route.pattern.replace(/:(\w+)/g, '{$1}')
      const local = Array.from(route.middleware.all(), (item) => item.name).includes(
        'localNetworkOnly'
      )
      for (const verb of route.methods.filter((name) => !['HEAD', 'OPTIONS'].includes(name))) {
        assert.equal(
          Boolean(paths[path][verb.toLowerCase()]['x-local-network-only']),
          local,
          verb + ' ' + path
        )
      }
    }
    assert.ok(paths['/api/system/services/install'].post['x-local-network-only'])
    assert.ok(paths['/api/workshop/upload'].post.responses['403'])
    assert.ok(paths['/api/mesh/send'].post['x-local-network-only'])
    assert.ok(!paths['/api/system/services'].get['x-local-network-only'])
    assert.ok(!paths['/api/system/settings'].get['x-local-network-only'])
    assert.ok(!paths['/api/inventory'].post['x-local-network-only'])
    assert.ok(!paths['/api/host-commands/{cmd}'].get['x-local-network-only'])
  })

  test('serves the settings link, local Scalar bundle, and a same-origin specification', async () => {
    const page = await get('/reference')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    const html = await page.text()
    assert.match(html, /\/api\/openapi\.json/)
    assert.match(html, /telemetry["']?\s*:\s*false/)
    assert.match(html, /withDefaultFonts["']?\s*:\s*false/)
    assert.doesNotMatch(html, /(?:src|href)=["'](?:https?:)?\/\//)
    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
    assert.ok(scripts.includes('/reference/assets/standalone.js'))
    for (const script of scripts) {
      const response = await get(script)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') ?? '', /javascript/)
      assert.match(await response.text(), /createApiReference/)
    }
    const settings = await readFile(
      new URL('../../inertia/layouts/SettingsLayout.tsx', import.meta.url),
      'utf8'
    )
    assert.match(settings, /name: 'API Reference', href: '\/reference'/)
    const serialized = JSON.stringify(await getDocument())
    assert.doesNotMatch(serialized, /grocy\.apiKey|HOSTED_CONTENT_APP_KEY/)
    if (process.env.APP_KEY) assert.ok(!serialized.includes(JSON.stringify(process.env.APP_KEY)))
  })
})

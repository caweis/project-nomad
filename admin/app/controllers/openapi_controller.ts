import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { HttpContext } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import { buildOpenApiDocument } from '#start/openapi/generator'
import { installedScalarBundle, scalarAsset } from '../../util/scalar_bundle.js'

const configuration = {
  url: '/api/openapi.json',
  theme: 'saturn',
  withDefaultFonts: false,
  telemetry: false,
  agent: { disabled: true },
  showDeveloperTools: 'never',
  hideClientButton: true,
}
const initialize = `Scalar.createApiReference('#app', ${JSON.stringify(configuration)})`
const scriptHash = createHash('sha256').update(initialize).digest('base64')
const policy = [
  "default-src 'self'",
  `script-src 'self' 'sha256-${scriptHash}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ')

const reference = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Project NOMAD API Reference</title>
</head>
<body>
  <div id="app"></div>
  <noscript>Enable JavaScript to browse the API, or open the <a href="/api/openapi.json">OpenAPI document</a>.</noscript>
  <script src="/reference/assets/standalone.js"></script>
  <script>${initialize}</script>
</body>
</html>`

export default class OpenApiController {
  spec({ response }: HttpContext) {
    return response.json(buildOpenApiDocument())
  }

  reference({ response }: HttpContext) {
    return response.header('Content-Security-Policy', policy).type('html').send(reference)
  }

  standalone({ response }: HttpContext) {
    const asset = app.inProduction
      ? app.publicPath('assets', scalarAsset)
      : fileURLToPath(installedScalarBundle())
    response.header('Cache-Control', 'no-cache').type('js').download(asset, true)
  }
}

// Vite copies this single browser asset into public/assets for production.
export const scalarAsset = 'api-reference/standalone.js'

export function installedScalarBundle() {
  return new URL('browser/standalone.js', import.meta.resolve('@scalar/api-reference'))
}

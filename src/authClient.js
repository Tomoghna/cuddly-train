export function getApiUrl(location, configuredUrl, isProduction = false) {
  if (configuredUrl) return configuredUrl.replace(/\/+$/, '')
  if (isProduction) return null
  const protocol = location.protocol === 'https:' ? 'https:' : 'http:'
  return `${protocol}//${location.hostname}:3001`
}

export async function apiRequest(apiUrl, path, options = {}) {
  if (!apiUrl) throw new Error('Account server URL is not configured.')

  const headers = new Headers(options.headers)
  if (options.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(`${apiUrl}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`)
  return result
}

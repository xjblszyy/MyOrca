import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { MobileRelayEndpointSchema } from '../../../../shared/remote-runtime/relay/mobile-relay-credential-contract'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'

const RELAY_ROUTES_FILENAME = 'runtime-environment-relay-routes.json'

// The resume token is a bearer for the Relay leg only; E2EE still authenticates the device token.
const RuntimeEnvironmentRelayRouteSchema = lazyZodSchema(() =>
  z.object({
    // Ties the route to one pairing: a server paired again without Relay must not keep dialing it.
    hostPublicKeyB64: z.string().min(1),
    pairedDeviceId: z.string().min(1),
    endpoint: MobileRelayEndpointSchema,
    credential: z.object({
      token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      version: z.number().int().positive(),
      expiresAt: z.number().int().nonnegative()
    })
  })
)

export type RuntimeEnvironmentRelayRoute = z.infer<typeof RuntimeEnvironmentRelayRouteSchema>

type Routes = Map<string, RuntimeEnvironmentRelayRoute>

const loaded = new Map<string, Routes>()
let writes: Promise<void> = Promise.resolve()

/**
 * How this computer reaches paired servers through Orca Relay, by environment id. Kept beside the
 * environment store, not in it: builds that predate Relay access rewrite that file without the field.
 * Read into memory once so connection setup never waits on the disk.
 */
export async function loadRuntimeEnvironmentRelayRoutes(userDataPath: string): Promise<void> {
  if (loaded.has(userDataPath)) {
    return
  }
  const routes: Routes = new Map()
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(userDataPath, RELAY_ROUTES_FILENAME), 'utf-8')
    )
    const entries =
      typeof parsed === 'object' && parsed !== null && 'routes' in parsed ? parsed.routes : null
    for (const [environmentId, value] of Object.entries(entries ?? {})) {
      const route = RuntimeEnvironmentRelayRouteSchema.safeParse(value)
      if (route.success) {
        routes.set(environmentId, route.data)
      }
    }
  } catch (error) {
    if (!isMissingFile(error)) {
      // The direct address still works without a route; pairing again restores Relay.
      console.warn('[runtime-environment-relay] Could not read saved Relay routes:', error)
    }
  }
  // A route saved while the file was being read is newer than what the file held.
  for (const [environmentId, route] of loaded.get(userDataPath) ?? []) {
    routes.set(environmentId, route)
  }
  loaded.set(userDataPath, routes)
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function routesFor(userDataPath: string): Routes {
  let routes = loaded.get(userDataPath)
  if (!routes) {
    routes = new Map()
    loaded.set(userDataPath, routes)
  }
  return routes
}

function persist(userDataPath: string, routes: Routes): void {
  const contents = JSON.stringify({ version: 1, routes: Object.fromEntries(routes) })
  // One write at a time, in order, so the file ends as the newest state.
  writes = writes
    .then(() => replaceRoutesFile(join(userDataPath, RELAY_ROUTES_FILENAME), contents))
    .then(
      () => undefined,
      (error) => console.warn('[runtime-environment-relay] Could not save Relay routes:', error)
    )
}

// Owner-only and atomic. The token only opens the Relay leg; the device token still signs in.
async function replaceRoutesFile(path: string, contents: string): Promise<void> {
  const staged = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(staged, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(staged, path)
  } catch (error) {
    await rm(staged, { force: true })
    throw error
  }
}

/** Resolves once every route change so far is on disk. */
export function runtimeEnvironmentRelayRoutesSettled(): Promise<void> {
  return writes
}

export function readRuntimeEnvironmentRelayRoute(
  userDataPath: string,
  environmentId: string
): RuntimeEnvironmentRelayRoute | null {
  return loaded.get(userDataPath)?.get(environmentId) ?? null
}

export function writeRuntimeEnvironmentRelayRoute(
  userDataPath: string,
  environmentId: string,
  route: RuntimeEnvironmentRelayRoute
): void {
  const routes = routesFor(userDataPath)
  routes.set(environmentId, route)
  persist(userDataPath, routes)
}

/** True when a route was removed. */
export function deleteRuntimeEnvironmentRelayRoute(
  userDataPath: string,
  environmentId: string
): boolean {
  const routes = routesFor(userDataPath)
  if (!routes.delete(environmentId)) {
    return false
  }
  persist(userDataPath, routes)
  return true
}

/** Drops every route that goes through `relayDirectorUrl`; returns the environments it took Relay from. */
export function deleteRuntimeEnvironmentRelayRoutesForDirector(
  userDataPath: string,
  relayDirectorUrl: string
): string[] {
  const routes = routesFor(userDataPath)
  const removed = [...routes]
    .filter(([, route]) => route.endpoint.directorUrl === relayDirectorUrl)
    .map(([environmentId]) => environmentId)
  if (removed.length === 0) {
    return removed
  }
  for (const environmentId of removed) {
    routes.delete(environmentId)
  }
  persist(userDataPath, routes)
  return removed
}

export function resetRuntimeEnvironmentRelayRouteStoreForTests(): void {
  loaded.clear()
}

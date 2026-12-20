import { getMainHttpClient } from '../../network/http-client'
import {
  MYORCA_RELEASE_FEED_URL,
  myOrcaInstallerUrl,
  myOrcaReleaseUrl,
  myOrcaReleaseVersion,
  newerMyOrcaReleases
} from '../../../shared/updater/myorca-release'
import { requestReleaseHead } from './updater-release-readiness'

export type MyOrcaUpdate = {
  version: string
  releaseUrl: string
  downloadUrl: string
}

const FEED_TIMEOUT_MS = 15_000
// A release whose installer is still uploading is skipped for the one before it.
const MAX_RELEASES_PROBED = 3

/** False only where the build never stamped a tag slot, so the upstream updater tests keep their feed. */
export function usesMyOrcaReleases(): boolean {
  return typeof MYORCA_RELEASE_TAG === 'string'
}

/** The newest fork release with an installer for this machine, or null when this build is current. */
export async function resolveMyOrcaUpdate(): Promise<MyOrcaUpdate | null> {
  // Builds without a release tag (local or manually dispatched) have nothing to compare against.
  const currentTag = usesMyOrcaReleases() ? MYORCA_RELEASE_TAG : ''
  if (!currentTag) {
    return null
  }
  const response = await getMainHttpClient().fetch(MYORCA_RELEASE_FEED_URL, {
    signal: AbortSignal.timeout(FEED_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`MyOrca release feed HTTP ${response.status}`)
  }
  const releases = newerMyOrcaReleases(currentTag, await response.text())
  for (const release of releases.slice(0, MAX_RELEASES_PROBED)) {
    const downloadUrl = myOrcaInstallerUrl(release, process.platform, process.arch)
    if (!downloadUrl) {
      return null
    }
    const head = await requestReleaseHead(downloadUrl)
    if (head && head.statusCode >= 200 && head.statusCode < 400) {
      return {
        version: myOrcaReleaseVersion(release),
        releaseUrl: myOrcaReleaseUrl(release),
        downloadUrl
      }
    }
  }
  return null
}

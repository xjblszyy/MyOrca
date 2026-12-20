const MYORCA_REPO_URL = 'https://github.com/xjblszyy/MyOrca'
export const MYORCA_RELEASE_FEED_URL = `${MYORCA_REPO_URL}/releases.atom`

export type MyOrcaRelease = {
  tag: string
  /** Upstream version the build is based on, then the fork's build number. */
  base: [number, number, number]
  build: number
}

const TAG_RE = /^myorca-(?:build|client)-v(\d+)\.(\d+)\.(\d+)-(\d+)$/
const FEED_TAG_RE = /href="https:\/\/github\.com\/xjblszyy\/MyOrca\/releases\/tag\/([^"]+)"/g

export function parseMyOrcaReleaseTag(tag: string): MyOrcaRelease | null {
  const match = TAG_RE.exec(tag)
  if (!match) {
    return null
  }
  const [major, minor, patch, build] = match.slice(1).map(Number)
  return { tag, base: [major, minor, patch], build }
}

function compareMyOrcaReleases(left: MyOrcaRelease, right: MyOrcaRelease): number {
  const leftParts = [...left.base, left.build]
  const rightParts = [...right.base, right.build]
  const index = leftParts.findIndex((part, at) => part !== rightParts[at])
  return index === -1 ? 0 : leftParts[index] - rightParts[index]
}

/** Releases in the feed that are newer than the running build, newest first. */
export function newerMyOrcaReleases(currentTag: string, feed: string): MyOrcaRelease[] {
  const current = parseMyOrcaReleaseTag(currentTag)
  if (!current) {
    return []
  }
  return [...feed.matchAll(FEED_TAG_RE)]
    .map((match) => parseMyOrcaReleaseTag(decodeURIComponent(match[1])))
    .filter((release): release is MyOrcaRelease => release !== null)
    .filter((release) => compareMyOrcaReleases(release, current) > 0)
    .sort((left, right) => compareMyOrcaReleases(right, left))
}

export function myOrcaReleaseVersion(release: MyOrcaRelease): string {
  return `${release.base.join('.')}-${release.build}`
}

export function myOrcaReleaseUrl(release: MyOrcaRelease): string {
  return `${MYORCA_REPO_URL}/releases/tag/${encodeURIComponent(release.tag)}`
}

/** The desktop installer the release workflow uploads for this platform, if it builds one. */
export function myOrcaInstallerUrl(
  release: MyOrcaRelease,
  platform: string,
  arch: string
): string | null {
  const name =
    platform === 'darwin' && arch === 'arm64'
      ? 'MyOrca-macos-arm64.dmg'
      : platform === 'win32' && arch === 'x64'
        ? 'MyOrca-windows-x64-setup.exe'
        : null
  return name && `${MYORCA_REPO_URL}/releases/download/${encodeURIComponent(release.tag)}/${name}`
}

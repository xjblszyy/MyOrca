import { describe, expect, it } from 'vitest'
import { myOrcaInstallerUrl, myOrcaReleaseVersion, newerMyOrcaReleases } from './myorca-release'

const entry = (tag: string): string =>
  `<entry><link rel="alternate" href="https://github.com/xjblszyy/MyOrca/releases/tag/${tag}"/></entry>`

describe('newerMyOrcaReleases', () => {
  it('orders by upstream version then build number, whatever the feed order or tag kind', () => {
    const feed = [
      'myorca-client-v1.4.315-1',
      'myorca-build-v1.4.315-10',
      'myorca-build-v1.4.315-2',
      'myorca-client-v1.4.316-1',
      'myorca-client-v1.4.312-9',
      'v1.4.999'
    ]
      .map(entry)
      .join('')

    const newer = newerMyOrcaReleases('myorca-build-v1.4.315-2', feed)

    expect(newer.map(myOrcaReleaseVersion)).toEqual(['1.4.316-1', '1.4.315-10'])
    expect(myOrcaInstallerUrl(newer[0], 'darwin', 'arm64')).toBe(
      'https://github.com/xjblszyy/MyOrca/releases/download/myorca-client-v1.4.316-1/MyOrca-macos-arm64.dmg'
    )
    expect(myOrcaInstallerUrl(newer[0], 'linux', 'arm64')).toBeNull()
  })

  it('offers nothing to a build without a release tag', () => {
    expect(newerMyOrcaReleases('', entry('myorca-build-v1.4.315-2'))).toEqual([])
  })
})

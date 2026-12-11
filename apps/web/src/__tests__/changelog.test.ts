import { describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  CHANGELOG_RELEASES,
  compareVersions,
  getReleasesSince,
  releaseQualifiesForAutoPopup,
  shouldAutoShowChangelog,
  type ChangelogRelease,
} from '../data/changelog';

const FIXTURE_RELEASES: ChangelogRelease[] = [
  {
    version: '0.7.0',
    date: '2026-12-12',
    title: 'Big Feature Drop',
    major: ['Added major feature'],
    minor: [],
    bugfixes: [],
  },
  {
    version: '0.6.2',
    date: '2026-12-11',
    title: 'Patch Fix',
    major: [],
    minor: [],
    bugfixes: ['Fixed a calculation bug'],
  },
  {
    version: '0.6.1',
    date: '2026-12-11',
    title: 'Minor Polish',
    major: [],
    minor: ['Improved toolbar layout'],
    bugfixes: ['Fixed a race condition'],
  },
  {
    version: '0.6.0',
    date: '2026-12-11',
    title: 'Closed Kan',
    major: ['Added Closed Kan support'],
    minor: [],
    bugfixes: [],
  },
];

describe('Changelog version comparison & auto-popup gating', () => {
  it('compares numeric semver strings accurately', () => {
    expect(compareVersions('0.6.2', '0.6.1')).toBeGreaterThan(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('0.6.2', '0.6.2')).toBe(0);
    expect(compareVersions('0.6.0', '0.6.1')).toBeLessThan(0);
  });

  it('filters releases strictly newer than lastSeenVersion in newest-first order', () => {
    const unseen = getReleasesSince('0.6.0', FIXTURE_RELEASES);
    expect(unseen.map((r) => r.version)).toEqual(['0.7.0', '0.6.2', '0.6.1']);
    expect(getReleasesSince('0.7.0', FIXTURE_RELEASES)).toEqual([]);
    expect(getReleasesSince(null, FIXTURE_RELEASES)).toEqual([]);
  });

  it('qualifies releases with major items by default and honors explicit notify overrides', () => {
    expect(releaseQualifiesForAutoPopup(FIXTURE_RELEASES[0])).toBe(true);
    expect(releaseQualifiesForAutoPopup(FIXTURE_RELEASES[1])).toBe(false);
    expect(releaseQualifiesForAutoPopup(FIXTURE_RELEASES[2])).toBe(false);

    expect(
      releaseQualifiesForAutoPopup({
        ...FIXTURE_RELEASES[2],
        notify: true,
      }),
    ).toBe(true);

    expect(
      releaseQualifiesForAutoPopup({
        ...FIXTURE_RELEASES[0],
        notify: false,
      }),
    ).toBe(false);
  });

  it('stays silent on bugfix-only and minor-only releases while retaining unseen list', () => {
    const patchOnly = FIXTURE_RELEASES.slice(1); // newest is 0.6.2 (bugfix), 0.6.1 (minor)

    const afterPatch = shouldAutoShowChangelog({
      lastSeenVersion: '0.6.1',
      showChangelogOnUpdate: true,
      releases: patchOnly,
    });
    expect(afterPatch.shouldShow).toBe(false);
    expect(afterPatch.unseen.map((r) => r.version)).toEqual(['0.6.2']);

    const afterMinorAndPatch = shouldAutoShowChangelog({
      lastSeenVersion: '0.6.0',
      showChangelogOnUpdate: true,
      releases: patchOnly,
    });
    expect(afterMinorAndPatch.shouldShow).toBe(false);
    expect(afterMinorAndPatch.unseen.map((r) => r.version)).toEqual(['0.6.2', '0.6.1']);
  });

  it('batches skipped bugfix and minor releases into the next qualifying major popup', () => {
    const res = shouldAutoShowChangelog({
      lastSeenVersion: '0.6.0',
      showChangelogOnUpdate: true,
      releases: FIXTURE_RELEASES,
    });
    expect(res.shouldShow).toBe(true);
    expect(res.unseen.map((r) => r.version)).toEqual(['0.7.0', '0.6.2', '0.6.1']);
  });

  it('triggers popup for minor release with notify: true and suppresses major with notify: false', () => {
    const minorNotify: ChangelogRelease[] = [
      { ...FIXTURE_RELEASES[2], notify: true },
      FIXTURE_RELEASES[3],
    ];
    expect(
      shouldAutoShowChangelog({
        lastSeenVersion: '0.6.0',
        showChangelogOnUpdate: true,
        releases: minorNotify,
      }).shouldShow,
    ).toBe(true);

    const silentMajor: ChangelogRelease[] = [
      { ...FIXTURE_RELEASES[0], notify: false },
      FIXTURE_RELEASES[1],
    ];
    expect(
      shouldAutoShowChangelog({
        lastSeenVersion: '0.6.2',
        showChangelogOnUpdate: true,
        releases: silentMajor,
      }).shouldShow,
    ).toBe(false);
  });

  it('suppresses auto-popup when user disabled showChangelogOnUpdate', () => {
    const res = shouldAutoShowChangelog({
      lastSeenVersion: '0.6.0',
      showChangelogOnUpdate: false,
      releases: FIXTURE_RELEASES,
    });
    expect(res).toEqual({ shouldShow: false, unseen: [] });
  });

  it('keeps APP_VERSION aligned with the latest entry in CHANGELOG_RELEASES', () => {
    expect(CHANGELOG_RELEASES[0]?.version).toBe(APP_VERSION);
  });
});

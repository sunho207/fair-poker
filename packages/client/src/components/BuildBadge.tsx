import { useEffect, useState } from 'react';

/**
 * Which build this is (spec "Verification UI"): the commit it was built from and the release hash
 * (SHA-256 of the bundle's manifest.json), linking to the release. The served code reports this about
 * itself, so it's informational: a modified copy could show anything. Real checks: `verify-cli
 * check-deploy`, or building it yourself.
 */
export function BuildBadge() {
  const commit = (import.meta.env.VITE_COMMIT as string | undefined) ?? '';
  const version = (import.meta.env.VITE_APP_VERSION as string | undefined) ?? '';
  const name = <span className="build-badge-version">Fair Poker {version}</span>;
  const releaseUrl = (import.meta.env.VITE_RELEASE_URL as string | undefined) || '';
  const [hash, setHash] = useState<string | null>(null);
  /** When the site's files were published: the server's Last-Modified for the manifest. */
  const [deployed, setDeployed] = useState<Date | null>(null);

  useEffect(() => {
    if (!commit) return;
    let live = true;
    void fetch('./manifest.json', { cache: 'no-store' })
      .then((r) => {
        if (!r.ok) return Promise.reject(new Error(String(r.status)));
        // Read at run time, not baked into the build (which would change the release hash).
        const at = new Date(r.headers.get('last-modified') ?? '');
        if (live && !Number.isNaN(at.getTime())) setDeployed(at);
        return r.arrayBuffer();
      })
      .then((buf) => crypto.subtle.digest('SHA-256', buf))
      .then((d) => live && setHash(Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')))
      .catch(() => live && setHash(''));
    return () => {
      live = false;
    };
  }, [commit]);

  const title =
    'Reported by the code you are running, so it can only inform: a modified copy could show anything. ' +
    'To check this site, run `verify-cli check-deploy` against the release, or build it yourself.';
  if (!commit)
    return (
      <div className="build-badge" title={title} data-version={version}>
        {name}
        Development build
      </div>
    );
  const text = (
    <>
      Build <code>{commit.slice(0, 7)}</code>
      {commit.endsWith('-dirty') && ' (modified)'} · <code>{hash === null ? '…' : hash ? hash.slice(0, 12) : 'no manifest'}</code>
    </>
  );
  return (
    <div className="build-badge" title={title} data-version={version} data-commit={commit} data-release={hash ?? ''}>
      {name}
      {releaseUrl ? (
        <a href={releaseUrl} target="_blank" rel="noreferrer">
          {text}
        </a>
      ) : (
        text
      )}
      {deployed && (
        <span className="build-badge-deployed" title={deployed.toISOString()}>
          Deployed {deployed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
        </span>
      )}
      <span className="build-badge-note">Informational only · verify with verify-cli</span>
    </div>
  );
}

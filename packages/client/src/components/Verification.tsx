import { type VerifyReport, fromB64url, handLabel } from '@fairpoker/core';

/** Hex (0–9, A–F), in groups of four. */
function hex(b64: string, bytes?: number): string {
  let raw: Uint8Array;
  try {
    raw = fromB64url(b64);
  } catch {
    return b64;
  }
  return Array.from(bytes ? raw.slice(0, bytes) : raw, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
    .match(/.{1,4}/g)!
    .join(' ');
}

/**
 * What a verification shows (the "Verify session" panel and the end of a game): that this device
 * re-checked the whole game itself and a fingerprint of the whole history. What that rests on
 * (counted) and the keys and maths behind it are in two sections, closed to begin with.
 */
export function Verification({ report }: { report: VerifyReport | 'running' }) {
  if (report === 'running') {
    return <p className="verify-running">Re-checking every signature and every proof on this device…</p>;
  }
  if (!report.ok) {
    return (
      <p className="verify-bad">
        ✗ Verification failed: {report.error}. Export the session and keep it: it is the evidence.
      </p>
    );
  }
  const c = report.checks;
  const allSigned = report.hands.filter((h) => h.signed === h.players).length;
  return (
    <div className="verification">
      <p className="verify-ok">✓ Verified on this device: the whole game, from the 1st record to the last.</p>
      <div className="verify-fingerprint">
        <span className="verify-fp-label">Game fingerprint</span>
        <code>{hex(report.fingerprint, 8)}</code>
      </div>
      {report.faults.length > 0 && <p className="verify-bad">Faults: {report.faults.join('; ')}</p>}
      {report.resume && (
        <p>
          Continued from an earlier session: {report.resume.valid} of {report.resume.total} players signed its last hand.
        </p>
      )}

      <details className="verify-more">
        <summary>What was checked</summary>
        <ul className="verify-checks">
          <li>
            <b>{c.relaySignatures}</b> records, each signed by the relay and chained to the one before it: changing any
            of them would break every link after it.
          </li>
          <li>
            <b>{c.playerSignatures}</b> moves, each signed by the player who made it with a key only their device holds:
            nobody can make a move for someone else.
          </li>
          <li>
            <b>{c.shuffles}</b> shuffles, every player shuffling every hand, each with a zero-knowledge proof that the
            deck was only reordered and re-locked: no card was added, removed, marked or seen.
          </li>
          <li>
            <b>{c.handKeys}</b> hand keys, each proven to belong to its player: every card stayed locked by everyone
            until they chose to open it.
          </li>
          <li>
            <b>{c.reveals}</b> card openings, each proven to come from its player's own key: no card was revealed by
            anyone else, and no player saw a card before its time.
          </li>
          <li>
            Every hand replayed by the rules here: all <b>{report.hands.length}</b> pots recomputed from the moves, and{' '}
            <b>
              {allSigned} of {report.hands.length}
            </b>{' '}
            hand results signed by every player in them.
          </li>
        </ul>
        {report.hands.length > 0 && (
          <ul className="verify-hands">
            {report.hands.map((h) => (
              <li key={h.hand}>
                <b>{handLabel(h.hand, report.realFrom ?? 0)}</b> · {h.shuffles} shuffle{h.shuffles === 1 ? '' : 's'} proven · {h.reveals} card
                {h.reveals === 1 ? '' : 's'} opened, proven · signed {h.signed}/{h.players}
                {h.outcome !== 'NORMAL' && ` · ${h.outcome === 'VOID' ? 'void' : 'forfeit'}`}
              </li>
            ))}
          </ul>
        )}
      </details>

      <details className="verify-more">
        <summary>The keys and the maths</summary>
        <div className="verify-crypto">
          <h4>How a card stays locked</h4>
          <ul className="verify-math">
            <li>
              Each player <i>i</i> picks a secret hand key <var>x</var>
              <sub>i</sub> and publishes <var>X</var>
              <sub>i</sub> = <var>x</var>
              <sub>i</sub>·<var>G</var> on the curve secp256k1, with a proof that they know <var>x</var>
              <sub>i</sub>. The deck is locked to the sum <var>X</var> = Σ <var>X</var>
              <sub>i</sub>, so it takes every player to open a card.
            </li>
            <li>
              A card <var>M</var> is locked (ElGamal) as (<var>C</var>
              <sub>1</sub>, <var>C</var>
              <sub>2</sub>) = (<var>r</var>·<var>G</var>, <var>M</var> + <var>r</var>·<var>X</var>) for a random{' '}
              <var>r</var>.
            </li>
            <li>
              Each shuffle reorders the 52 locked cards with a secret permutation π and re-locks each with fresh
              randomness: (<var>C</var>
              <sub>1</sub> + <var>s</var>·<var>G</var>, <var>C</var>
              <sub>2</sub> + <var>s</var>·<var>X</var>). A Bayer–Groth zero-knowledge proof shows the new deck is exactly
              that, without revealing π or <var>s</var>. If any one player shuffled honestly, nobody knows the order.
            </li>
            <li>
              To open a card, each player gives a token <var>D</var>
              <sub>i</sub> = <var>x</var>
              <sub>i</sub>·<var>C</var>
              <sub>1</sub>, with a Chaum–Pedersen (DLEQ) proof that it uses the same <var>x</var>
              <sub>i</sub> as <var>X</var>
              <sub>i</sub>. Then <var>M</var> = <var>C</var>
              <sub>2</sub> − Σ <var>D</var>
              <sub>i</sub>. For a hole card, its owner keeps their own token, so only they can open it.
            </li>
            <li>
              Every proof is bound to this table and hand, so none can be reused elsewhere.
            </li>
          </ul>

          <h4>How the history can't be changed</h4>
          <ul className="verify-math">
            <li>
              Every move is signed (Ed25519) with its player's seat key. The relay numbers it, timestamps it, and signs
              it into record <var>n</var>, which contains <var>h</var>
              <sub>n−1</sub> = SHA-256(record <var>n</var>−1). Changing any record changes every hash after it.
            </li>
            <li>
              The game fingerprint is the first 8 bytes of <var>h</var> for the last record.
            </li>
          </ul>

          <h4>The keys</h4>
          <p className="verify-keys-note">
            These are public keys: they can only check signatures and proofs. The matching secret keys never leave each
            player's device.
          </p>
          <dl className="verify-keys">
            <dt>Relay's public key (Ed25519)</dt>
            <dd>
              <code>{hex(report.keys.relay)}</code>
            </dd>
            {report.keys.seats.map((s) => (
              <div key={s.key}>
                <dt>{s.name}'s public key (Ed25519)</dt>
                <dd>
                  <code>{hex(s.key)}</code>
                </dd>
              </div>
            ))}
          </dl>
          {report.hands.some((h) => h.handKeys.length > 0) && (
            <>
              <h4>Public hand keys (secp256k1), hand by hand</h4>
              <dl className="verify-keys">
                {report.hands.map((h) => (
                  <div key={h.hand}>
                    <dt>Hand {handLabel(h.hand, report.realFrom ?? 0)}</dt>
                    {h.handKeys.map((k) => (
                      <dd key={k.key}>
                        {k.name}: <code>{hex(k.key)}</code>
                      </dd>
                    ))}
                  </div>
                ))}
              </dl>
            </>
          )}
          <p className="verify-hash">
            Last record hash: <code>{hex(report.fingerprint)}</code>
          </p>
        </div>
      </details>

      <p className="verify-note">
        Rather not trust this app? Export the session and check it on your own computer with <code>verify-cli</code>.
      </p>
    </div>
  );
}

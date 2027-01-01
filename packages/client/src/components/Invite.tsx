import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { renderSVG } from 'uqr';

/**
 * Sharing the table: copy the link, or show it as a QR code for friends in the room to scan.
 * `big` is the host's call to action before the first hand: a copy button and a QR button side by
 * side. Otherwise one "Invite" chip opens a panel with both.
 */
export function Invite({ link, big }: { link: string; big?: boolean }) {
  const [open, setOpen] = useState(false);
  const copy = useCopy(link);
  return (
    <>
      {big ? (
        <>
          <button className="btn btn-call" type="button" onClick={copy.run} title={link}>
            {copy.done ? 'Link copied' : 'Copy invite link'}
          </button>
          <button className="btn" type="button" data-invite-toggle onClick={() => setOpen(true)}>
            QR code
          </button>
        </>
      ) : (
        <button className="chip-btn" type="button" data-invite-toggle aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          Invite
        </button>
      )}
      {/* On the body: the dock's transforms would otherwise anchor this fixed panel to the dock. */}
      {open && createPortal(<InvitePanel link={link} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

/** The invite panel on its own, opened from elsewhere (the phone's table menu). */
export function InviteSheet({ link, onClose }: { link: string; onClose: () => void }) {
  return createPortal(<InvitePanel link={link} onClose={onClose} />, document.body);
}

function InvitePanel({ link, onClose }: { link: string; onClose: () => void }) {
  const copy = useCopy(link);
  const panel = useRef<HTMLDivElement>(null);
  // Dark modules on white with a quiet zone: what phone cameras read most reliably.
  const svg = useMemo(() => renderSVG(link, { border: 2, whiteColor: '#fff', blackColor: '#111' }), [link]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const away = (e: PointerEvent) => {
      const t = e.target as Element;
      // The opener toggles on its own click; closing here too would reopen it.
      if (panel.current?.contains(t) || t.closest?.('[data-invite-toggle]')) return;
      onClose();
    };
    window.addEventListener('keydown', key, true);
    // Next tick, so the click that opened the panel doesn't close it.
    const t = setTimeout(() => window.addEventListener('pointerdown', away), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', away);
    };
  }, [onClose]);
  return (
    <div className="invite-panel" ref={panel} role="dialog" aria-label="Invite friends">
      <div className="invite-head">
        <span>Invite friends</span>
        <button className="invite-close" type="button" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="invite-qr" role="img" aria-label="QR code for the table link" dangerouslySetInnerHTML={{ __html: svg }} />
      <p className="invite-hint">Scan with a phone camera to join this table.</p>
      <div className="invite-link">
        <code title={link}>{link}</code>
        <button className="chip-btn" type="button" onClick={copy.run}>
          {copy.done ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

function useCopy(text: string): { done: boolean; run: () => void } {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1800);
    return () => clearTimeout(t);
  }, [done]);
  const run = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
    } catch {
      window.prompt('Copy this link', text);
    }
  };
  return { done, run: () => void run() };
}

/** The shared screen's corner: a QR code for phones in the room to scan and join. */
export function TableQr({ link }: { link: string }) {
  const svg = useMemo(() => renderSVG(link, { border: 2, whiteColor: '#fff', blackColor: '#111' }), [link]);
  return (
    <div className="table-qr">
      <div className="table-qr-code" role="img" aria-label="QR code for the table link" dangerouslySetInnerHTML={{ __html: svg }} />
      <span>Scan to join</span>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Lobby, type LobbySettings } from './screens/Lobby';
import { TableScreen } from './screens/TableScreen';
import { type CreateTable, NetTable, newTableId } from './game/netTable';
import { unlockAudio } from './sound';

/** `#/t/<tableId>` opens an online table; `#/t/<tableId>/show` shows it for everyone on phones. */
function tableFromHash(): string | null {
  const m = location.hash.match(/^#\/t\/([A-Za-z0-9_-]{22})(\/show)?$/);
  return m ? m[1]! : null;
}
const showingFromHash = () => /\/show$/.test(location.hash);

export function App() {
  const [tableId, setTableId] = useState(tableFromHash);
  const [showing, setShowing] = useState(showingFromHash);
  const [net, setNet] = useState<NetTable | null>(null);
  /** Settings for a table this browser is creating, used once when it connects. */
  const creating = useRef<CreateTable | undefined>(undefined);
  /** Computer players to seat at the table this browser is creating. */
  const computers = useRef(0);

  useEffect(() => {
    const onHash = () => {
      setTableId(tableFromHash());
      setShowing(showingFromHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!tableId) {
      setNet(null);
      return;
    }
    const t = new NetTable({ tableId, create: creating.current });
    setNet(t);
    return () => t.destroy();
  }, [tableId]);

  const leaveOnline = () => {
    net?.leave();
    creating.current = undefined;
    // Give the LEAVE a moment to go out before the connection closes.
    setTimeout(() => {
      history.pushState(null, '', location.pathname + location.search);
      setTableId(null);
    }, 120);
  };

  if (tableId && net) {
    return (
      <TableScreen
        controller={net}
        tableName=""
        onLeave={leaveOnline}
        display={showing}
        addComputers={computers.current}
        onComputersAdded={() => (computers.current = 0)}
        // In the link, so a TV that reloads stays the table's display. Not a new history entry.
        onDisplay={(on) => location.replace(`#/t/${tableId}${on ? '/show' : ''}`)}
      />
    );
  }
  if (tableId) return null;

  return (
    <Lobby
      onStart={(settings: LobbySettings) => {
        unlockAudio();
        // Tests shorten the pause between hands with this (undocumented) setting.
        const nextHandMs = Number(localStorage.getItem('fairpoker.nextHandMs')) || undefined;
        creating.current = {
          name: settings.tableName,
          config: settings.config,
          heroName: settings.heroName,
          nextHandMs,
          ...(settings.resume ? { resume: settings.resume } : {}),
          ...(settings.readyCheck ? { readyCheck: true } : {}),
          ...(settings.practice ? { practice: true } : {}),
        };
        computers.current = settings.computers ?? 0;
        location.hash = `#/t/${newTableId()}`;
      }}
    />
  );
}

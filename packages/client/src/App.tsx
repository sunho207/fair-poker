import { useEffect, useRef, useState } from 'react';
import { Lobby, type LobbySettings } from './screens/Lobby';
import { TableScreen } from './screens/TableScreen';
import { type CreateTable, NetTable, newTableId } from './game/netTable';
import { unlockAudio } from './sound';

/** `#/t/<tableId>` opens an online table. */
function tableFromHash(): string | null {
  const m = location.hash.match(/^#\/t\/([A-Za-z0-9_-]{22})$/);
  return m ? m[1]! : null;
}

export function App() {
  const [tableId, setTableId] = useState(tableFromHash);
  const [net, setNet] = useState<NetTable | null>(null);
  /** Settings for a table this browser is creating, used once when it connects. */
  const creating = useRef<CreateTable | undefined>(undefined);

  useEffect(() => {
    const onHash = () => setTableId(tableFromHash());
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
    return <TableScreen controller={net} tableName="" onLeave={leaveOnline} />;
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
        location.hash = `#/t/${newTableId()}`;
      }}
    />
  );
}

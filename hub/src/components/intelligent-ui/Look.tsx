import { useContext, type CSSProperties, type ReactNode } from 'react';
import { AppColour, useOwn } from './draw/hooks';
import './intelligent-ui.css';

/** What every app and every block of one stands in: its sizes, and the colour its drawings are in. */
export function Look({ colour, children }: { colour?: string; children: ReactNode }) {
  const outer = useContext(AppColour);
  return (
    <AppColour.Provider value={colour ?? outer}>
      <Room>{children}</Room>
    </AppColour.Provider>
  );
}

function Room({ children }: { children: ReactNode }) {
  return (
    <div className="ui" style={{ '--own': useOwn() } as CSSProperties}>
      {children}
    </div>
  );
}

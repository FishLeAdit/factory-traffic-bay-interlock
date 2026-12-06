import { useState } from 'react';
import { VehicleIcon } from './VehicleIcon';

const KEY = 'bay-console:first-run-hint-dismissed';

/** A short "try this first" for someone opening the console for the first time. Dismissed for good. */
export function FirstRunHint() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  });
  if (dismissed) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // Private mode etc.: it just shows again next time.
    }
  };

  return (
    <aside className="first-run" aria-label="Getting started">
      <p>
        <strong>Try this first.</strong> Press the truck <VehicleIcon type="TRUCK" size={15} /> next to North a few times, then the
        emergency vehicle <VehicleIcon type="EMERGENCY" size={15} /> next to East. Watch the floor plan: the lights go through yellow
        and all-red before the emergency gets its green. The full demo script is in the README.
      </p>
      <button type="button" className="btn-quiet" onClick={dismiss}>
        Got it
      </button>
    </aside>
  );
}

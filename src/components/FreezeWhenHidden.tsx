import React from 'react';

interface FreezeWhenHiddenProps {
  /** Whether the wrapped panel is currently shown. */
  visible: boolean;
  /** While true, a panel that stays hidden skips parent-driven re-renders. */
  freeze: boolean;
  children: React.ReactNode;
}

/**
 * Hidden workspace panels stay mounted so their local state survives
 * navigation, which also means every App state change re-renders them. During
 * mobility playback App changes state on every waypoint, so re-rendering a
 * dozen invisible panels each step costs frame time for nothing.
 *
 * While `freeze` is set, a panel that was hidden and is still hidden keeps its
 * last rendered output. It re-renders with current props as soon as it becomes
 * visible or the freeze ends, so effects keyed on props catch up then. The
 * panel's own state updates (in-flight jobs, polling) are not affected.
 */
export const FreezeWhenHidden = React.memo(
  function FreezeWhenHidden({ children }: FreezeWhenHiddenProps) {
    return <>{children}</>;
  },
  (prev, next) => prev.freeze && next.freeze && !prev.visible && !next.visible,
);

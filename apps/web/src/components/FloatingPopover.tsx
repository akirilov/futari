/**
 * Portal surface container for floating EV / wait / ukeire popovers.
 * Paired with the hooks in `useFloatingPopover.ts`.
 */

import type React from 'react';
import { createPortal } from 'react-dom';

export interface FloatingPopoverSurfaceProps {
  open: boolean;
  popoverRef: React.RefObject<HTMLDivElement | null>;
  coords: { top: number; left: number; ready: boolean };
  role?: 'tooltip' | 'dialog';
  dir?: 'ltr' | 'rtl';
  className: string;
  style?: React.CSSProperties;
  onCancelClose: () => void;
  onScheduleClose: () => void;
  onBlur?: (e: React.FocusEvent<HTMLDivElement>) => void;
  children: React.ReactNode;
}

export const FloatingPopoverSurface: React.FC<FloatingPopoverSurfaceProps> = ({
  open,
  popoverRef,
  coords,
  role = 'tooltip',
  dir,
  className,
  style,
  onCancelClose,
  onScheduleClose,
  onBlur,
  children,
}) => {
  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={popoverRef}
      role={role}
      dir={dir}
      onClick={(e) => e.stopPropagation()}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') onCancelClose();
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'touch') onScheduleClose();
      }}
      onBlur={onBlur}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        visibility: coords.ready ? 'visible' : 'hidden',
        ...style,
      }}
      className={`max-h-[70vh] overflow-y-auto ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
};

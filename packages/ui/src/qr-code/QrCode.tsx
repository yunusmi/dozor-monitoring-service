import { useMemo } from 'react';
import './qr-code.css';

/**
 * An encoded QR symbol as the kit reads it: `size` modules per side and `get(row, col)`, truthy for a dark module. The `modules`
 * (BitMatrix) of the `qrcode` package fit as they are; the kit itself encodes nothing (no dependency, the app brings the encoder).
 */
export interface QrModules {
  readonly size: number;
  get(row: number, col: number): number | boolean;
}

/** The light margin the standard asks for on every side, in modules. */
export const QR_QUIET_ZONE = 4;
/** Version 40 is the largest symbol: 177 modules per side. Anything else is not a QR code. */
const MAX_SIZE = 177;

/** The dark modules as one SVG path, shifted by the quiet zone. Row `y`, column `x`: `get(y, x)`. An invalid matrix draws nothing. */
export function qrPath(modules: QrModules, quietZone: number = QR_QUIET_ZONE): string {
  const n = modules.size;
  if (!Number.isInteger(n) || n < 1 || n > MAX_SIZE) return '';
  let d = '';
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (modules.get(y, x)) d += `M${String(x + quietZone)} ${String(y + quietZone)}h1v1h-1z`;
    }
  }
  return d;
}

export interface QrCodeProps {
  readonly modules: QrModules;
  /** The text alternative (what the code is for). The payload itself is never written into the page. */
  readonly label: string;
  /** Rendered side in px; without it the code fills its box (CSS). */
  readonly size?: number;
  readonly className?: string;
}

/**
 * The QR code as an inline SVG: black modules on white with a quiet zone of 4 modules, the same in every theme. Only shapes are
 * rendered: the encoded text is never in the DOM as text, a title or an attribute.
 */
export function QrCode({ modules, label, size, className }: QrCodeProps) {
  const d = useMemo(() => qrPath(modules, QR_QUIET_ZONE), [modules]);
  const box = (Number.isInteger(modules.size) && modules.size > 0 && modules.size <= MAX_SIZE ? modules.size : 0) + QR_QUIET_ZONE * 2;
  return (
    <svg
      className={className === undefined ? 'dz-qr' : `dz-qr ${className}`}
      role="img"
      aria-label={label}
      focusable="false"
      viewBox={`0 0 ${String(box)} ${String(box)}`}
      shapeRendering="crispEdges"
      {...(size === undefined ? {} : { width: size, height: size })}
    >
      <rect width={box} height={box} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

import QRCode from 'qrcode';
import { useMemo } from 'react';

export interface QrCodeSvgProps {
  readonly value: string;
  readonly label: string;
}

/** Deterministic SVG QR matrix generated locally from otpauth_url without dangerouslySetInnerHTML or inline data URLs. */
export function QrCodeSvg({ value, label }: QrCodeSvgProps) {
  const matrix = useMemo(() => {
    const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const cells: string[] = [];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (qr.modules.get(x, y)) cells.push(`M${x},${y}h1v1h-1z`);
      }
    }
    return { size, path: cells.join('') };
  }, [value]);

  // Scanners need dark modules on a light ground with a quiet zone of 4 modules, in every theme: an inverted code (light on dark) is
  // not read by many apps. This is the one deliberate exception to "no hard-coded colours": the colours are part of the code's
  // meaning, not of the theme, so they are literal black and white and the box around them takes no theme colour either.
  const QUIET = 4;
  const side = matrix.size + QUIET * 2;
  return (
    <div className="auth-qr-box">
      <svg
        role="img"
        aria-label={label}
        viewBox={`${-QUIET} ${-QUIET} ${side} ${side}`}
        className="auth-qr-svg"
        shapeRendering="crispEdges"
      >
        <rect x={-QUIET} y={-QUIET} width={side} height={side} fill="#fff" />
        <path d={matrix.path} fill="#000" />
      </svg>
    </div>
  );
}

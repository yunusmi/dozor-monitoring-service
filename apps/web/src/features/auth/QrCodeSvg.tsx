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

  return (
    <div className="auth-qr-box">
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${matrix.size} ${matrix.size}`}
        className="auth-qr-svg"
        shapeRendering="crispEdges"
      >
        <path d={matrix.path} fill="var(--color-neutral-900)" />
      </svg>
    </div>
  );
}

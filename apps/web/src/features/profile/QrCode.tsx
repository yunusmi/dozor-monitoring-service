import { create } from 'qrcode';
import { useMemo } from 'react';

const QUIET_ZONE = 4;

/**
 * The QR code as an inline SVG, ALWAYS black on white whatever the theme (a scanner reads dark modules on a light ground; the T-036 review).
 * The payload is turned into shapes and is never written into the DOM as text, a title or an attribute.
 */
export function QrCode({ payload, label, size = 192 }: { payload: string; label: string; size?: number }) {
  const shape = useMemo(() => {
    const qr = create(payload, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    let d = '';
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        if (qr.modules.get(y, x)) d += `M${String(x + QUIET_ZONE)} ${String(y + QUIET_ZONE)}h1v1h-1z`;
      }
    }
    return { d, box: n + QUIET_ZONE * 2 };
  }, [payload]);
  return (
    <svg className="profile-qr" role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${String(shape.box)} ${String(shape.box)}`} shapeRendering="crispEdges">
      <rect width={shape.box} height={shape.box} fill="white" />
      <path d={shape.d} fill="black" />
    </svg>
  );
}

import type { ReactElement } from 'react';
import type { ErrorPageKind } from './model';

// The pictures of the mockup (designs/Dozor - страницы ошибок.dc.html, ER1-ER8), path for path. One language for all of them: the pulse
// line, the sign "D" and its dot. Colours and motion come from error-page.css (classes dze-*), never from attributes.

/** The D of the sign, in the 1200x240 box of the picture. */
const D = 'M544 46 H584 A72 72 0 0 1 584 190 H544 Z';
/** The pulse that runs into the sign; `from` and `to` are the x of its ends, `at` where the beat starts. */
const pulse = (from: number, at: number, to: number): string => `M${from} 190 H${at} l16 -20 l16 20 h20 l18 -56 l24 78 l18 -42 l10 20 H${to}`;
/** The queue of beats pushed back on 429. */
const QUEUE = `M-820 190 H-800${' l12 -20 l12 20 l14 -56 l20 78 l16 -42 l12 20 l12 0 h22'.repeat(11)}`;

const ART: Readonly<Record<ErrorPageKind, () => ReactElement>> = {
  // the pulse runs to the sign and finds "4 D 4" with an empty place further on; the dot looks around
  notFound: () => (
    <>
      <path className="dze-l" d={pulse(-700, 220, 484)} />
      <path className="dze-go dze-run" d={pulse(-20, 220, 484)} />
      <path className="dze-l is-dash" d="M800 190 H1900" />
      <path className="dze-n" d="M484 190 V46 L404 148 H510" />
      <path className="dze-d" d={D} />
      <circle className="dze-dot dze-look" cx="584" cy="118" r="22" />
      <path className="dze-n" d="M770 190 V46 L690 148 H796" />
    </>
  ),
  // the pulse knocks at a closed sign: the dot is a keyhole
  forbidden: () => (
    <>
      <path className="dze-l" d={pulse(-700, 270, 470)} />
      <path className="dze-go dze-knock" d={pulse(0, 270, 470)} />
      <path className="dze-d" d={D} />
      <path className="dze-dot" d="M588 84 a22 22 0 0 1 11 41 l8 31 h-38 l8 -31 a22 22 0 0 1 11 -41 Z" />
    </>
  ),
  // a flat line; the dot is an empty ring that blinks: nobody is signed in
  signedOut: () => (
    <>
      <path className="dze-l is-dim" d="M-700 190 H544" />
      <path className="dze-d" d={D} />
      <circle className="dze-ring dze-blink" cx="584" cy="118" r="20" />
    </>
  ),
  // the line is cut before a dashed sign: the link led somewhere that is gone
  gone: () => (
    <>
      <path className="dze-l" d={pulse(-700, 250, 440)} />
      <path className="dze-l is-dim" d="M500 190 H544" />
      <path className="dze-l" d="M440 190 l14 -16 M500 190 l-14 16" />
      <path className="dze-d is-dash" d={D} />
      <circle className="dze-dot is-off" cx="584" cy="118" r="22" />
    </>
  ),
  // the beats queue up behind the sign, which turns a ring: slowed down
  rateLimited: () => (
    <>
      <g className="dze-push">
        <path className="dze-l" d={QUEUE} />
      </g>
      <path className="dze-mask" d="M524 0 H1200 V240 H524 Z" />
      <path className="dze-d" d={D} />
      <circle className="dze-dot" cx="584" cy="118" r="14" />
      <circle className="dze-ring dze-turn" cx="584" cy="118" r="34" strokeDasharray="120 94" />
    </>
  ),
  // the sign is broken open and the dot blinks red: it broke on our side
  server: () => (
    <>
      <path className="dze-l" d={pulse(-700, 300, 544)} />
      <path className="dze-d" d="M653 138 A72 72 0 0 1 584 190 H544 V46 H584 A72 72 0 0 1 648 84" />
      <path className="dze-l is-bad" d="M676 98 l26 -12 M680 114 h32 M674 130 l24 14" />
      <circle className="dze-dot is-bad dze-blink" cx="584" cy="118" r="22" />
    </>
  ),
  // the pulse knocks at a dim sign and nobody answers
  unavailable: () => (
    <>
      <path className="dze-l is-dim" d={pulse(-700, 300, 470)} />
      <path className="dze-go dze-knock" d={pulse(0, 300, 470)} />
      <path className="dze-d is-dim" d={D} />
      <circle className="dze-dot is-off" cx="584" cy="118" r="22" />
    </>
  ),
  // the sign is being built again, the dot is yellow: planned work
  maintenance: () => (
    <>
      <path className="dze-l is-dim" d="M-700 190 H544" />
      <path className="dze-d is-dim" d={D} />
      <path className="dze-d dze-build" d={D} />
      <circle className="dze-dot is-warn" cx="584" cy="118" r="22" />
    </>
  ),
  // everything dim, the line is cut: no link
  offline: () => (
    <>
      <path className="dze-l is-dim" d={pulse(-700, 210, 400)} />
      <path className="dze-l is-dim" d="M400 190 l18 -22 M478 190 l-18 22" />
      <path className="dze-l is-dim" d="M478 190 H544" />
      <path className="dze-d is-dim" d={D} />
      <circle className="dze-dot is-off dze-blink" cx="584" cy="118" r="22" />
    </>
  ),
  // a new sign slides over the old one
  update: () => (
    <>
      <path className="dze-l" d={pulse(-700, 300, 544)} />
      <path className="dze-d is-dim" d={D} transform="translate(-44 -26)" />
      <g className="dze-new">
        <path className="dze-erase" d={D} />
        <path className="dze-d" d={D} />
        <circle className="dze-dot" cx="584" cy="118" r="22" />
      </g>
    </>
  ),
};

/** The picture of a page. Decoration only: hidden from assistive technology, the heading and the text say everything. */
export function ErrorArt({ kind }: { kind: ErrorPageKind }) {
  return (
    <svg className="dze-art" viewBox="0 0 1200 240" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      {ART[kind]()}
    </svg>
  );
}

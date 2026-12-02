// One rule for invisible and separator characters, used by every check of this domain (names, emails, addresses,
// host templates, passwords). The plain space U+0020 is the only separator that may appear in text.
// Sources of this directory hold such characters as \u escapes only (text.test.ts reads the bytes).

// Control and format characters, lone surrogates, unassigned code points (nobody knows how they will be drawn; some of
// them already count as pictographs), every separator but the plain space, characters that are drawn as
// nothing (soft hyphen, zero width, bidi marks, variation selectors, Hangul fillers) and the blank Braille pattern.
const INVISIBLE = /(?! )[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
const INVISIBLE_ALL = new RegExp(INVISIBLE.source, 'gu');
const CONTROL = /\p{Cc}/u;
// The part of the rule that takes no room in a word: dropped when a name becomes a slug or a key.
const ZERO_WIDTH_ALL = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

// An emoji as it is typed: pictographs with a variation selector or a skin tone, joined by a zero width joiner.
// Q-57 is open: the joiner and the selector are accepted in environment names only.
const EMOJI_ALL =
  /(?!\p{Cn})\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?(?:\u200d(?!\p{Cn})\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?)*/gu;

export function hasInvisibleCharacters(s: string): boolean {
  return INVISIBLE.test(s);
}

export function hasControlCharacters(s: string): boolean {
  return CONTROL.test(s);
}

/** The rule for names that people read: the joiner and the variation selector are fine inside an emoji and nowhere else. */
export function hasInvisibleOutsideEmoji(s: string): boolean {
  return hasInvisibleCharacters(s.replace(EMOJI_ALL, 'x'));
}

/** Removes everything the rule calls invisible or a separator, keeps plain spaces. For comparison only. */
export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE_ALL, '');
}

/** Removes the characters that take no room inside a word (zero width, soft hyphen, bidi marks). */
export function dropZeroWidth(s: string): string {
  return s.replace(ZERO_WIDTH_ALL, '');
}

/** Percent-encodes plain spaces and everything the rule refuses, the way the URL parser would. */
export function encodeInvisible(s: string): string {
  // A lone surrogate has no UTF-8 form: the URL parser writes U+FFFD instead.
  return s.replace(/ /g, '%20').replace(INVISIBLE_ALL, (ch) => encodeURIComponent(/\p{Cs}/u.test(ch) ? '\ufffd' : ch));
}

/**
 * `trim` that removes plain spaces only. Text with invisible characters comes back untouched, so a leading BOM or
 * a no-break space is not silently dropped and is found by the checks that follow.
 */
export function trimSpaces(s: string): string {
  return hasInvisibleCharacters(s) ? s : s.trim();
}

import { describe, expect, it } from 'vitest';
import { plain, plainPieces } from '../src/holder/redact.ts';

const ESC = '\u001B';

describe('plainPieces', () => {
  it.each([
    ['a colour code', `a${ESC}[1;31mb`],
    ['an 8-bit colour code', 'a\u009B31mb'],
    ['a title ended by BEL', `a${ESC}]0;title\u0007b`],
    ['a long title ended by ST', `a${ESC}]0;${'t'.repeat(40)}${ESC}\\b`],
    ['a long device string', `a${ESC}P${'p'.repeat(40)}\u009Cb`],
    ['a charset escape', `a${ESC}\u0007\u0007\u0007\u0007\u0007\u0007\u0007\u0007\u0007(Bb`],
    ['control characters inside a sequence', `a${ESC}\u0001[\u00023\u00031mb`],
    ['a long parameter list', `a${ESC}[${'1;'.repeat(30)}mb`],
  ])('gives what plain gives for %s, however it is split', (_what, text) => {
    for (let first = 0; first <= text.length; first++) {
      for (let second = first; second <= text.length; second++) {
        const shown = plainPieces();
        expect(shown(text.slice(0, first)) + shown(text.slice(first, second)) + shown(text.slice(second))).toBe(plain(text));
      }
    }
  });
});

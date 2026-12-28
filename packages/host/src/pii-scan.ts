/**
 * Personal data with a shape that can be checked rather than guessed: an email address, and a payment card number that
 * passes the Luhn check. Anything that takes judgement (names, phone numbers, addresses) is left to the memory
 * watch's classifier; this is the floor that holds when no model is available.
 */

// Tried only where a run of these characters starts: from each word in it, a long base64 string takes minutes.
export const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/;

const EMAIL_GLOBAL = new RegExp(EMAIL.source, 'g');

/** Runs of 13 to 19 digits, optionally grouped by single spaces or dashes, as card numbers are written. */
const DIGIT_RUN = /\b\d(?:[ -]?\d){12,18}\b/g;

/** The Luhn checksum every payment card number satisfies; filters out ids, timestamps and other long numbers. */
export function luhn(digits: string): boolean {
  let sum = 0;

  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;

    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }

    sum += d;
  }

  return sum % 10 === 0;
}

/** The kinds of personal data `text` contains, or an empty list. */
export function findPersonalData(text: string): string[] {
  const kinds: string[] = [];
  if (EMAIL.test(text)) kinds.push('email address');

  for (const match of text.matchAll(DIGIT_RUN)) {
    const digits = match[0].replace(/\D/g, '');
    // All one digit passes Luhn trivially (0000…) and is never a real card.
    if (/^(\d)\1+$/.test(digits)) continue;

    if (luhn(digits)) {
      kinds.push('card number');
      break;
    }
  }

  return kinds;
}

/** Replaces personal data detected by `findPersonalData` (email addresses and Luhn-valid card numbers) with placeholders. */
export function redactPersonalData(text: string): string {
  return text
    .replace(EMAIL_GLOBAL, '[REDACTED:email]')
    .replace(DIGIT_RUN, match => {
      const digits = match.replace(/\D/g, '');
      if (/^(\d)\1+$/.test(digits)) return match;

      return luhn(digits) ? '[REDACTED:card]' : match;
    });
}

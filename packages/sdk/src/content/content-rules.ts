/**
 * Content rules (SPEC §2, D23): only UTF-8 text ships, at most 1 MiB per
 * file. The same rules gate both settle (as lint) and connector sync (which
 * bypasses lint and must enforce them itself), so they live here once.
 */

import type { LintError } from '../errors.js';

export const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB

/** Both rules are independent; a huge binary reports both findings. */
export function checkContent(rel: string, bytes: Uint8Array): LintError[] {
  const errors: LintError[] = [];

  // A NUL byte is a binary tell even in otherwise-valid UTF-8, so it is
  // checked on its own before decoding.
  let text = !bytes.includes(0);
  if (text) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = false;
    }
  }
  if (!text) {
    errors.push({
      code: 'not_text',
      path: rel,
      message: `${rel} is not UTF-8 text`,
      hint: 'Remove the file; binaries don\'t ship (D23).',
    });
  }

  if (bytes.byteLength > MAX_FILE_BYTES) {
    errors.push({
      code: 'too_large',
      path: rel,
      message: `${rel} is ${bytes.byteLength} bytes; max is ${MAX_FILE_BYTES} (1 MiB)`,
      hint: 'Split or trim the file to fit under 1 MiB.',
    });
  }

  return errors;
}

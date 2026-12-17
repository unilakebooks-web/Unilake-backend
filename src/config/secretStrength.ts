// How long the secrets that guard payment and courier notifications and sign-in should be.
//
// No provider publishes a minimum, so this is our own rule. For now a short secret only
// produces a warning at start-up: stopping the server on an existing short secret would stop
// a release from becoming healthy. Once the secrets are confirmed or rotated, the warning
// becomes a hard stop (exit at start-up, as for a missing variable).
export const MIN_SECRET_LENGTH = 32;

export interface ShortSecret {
  name: string;
  length: number;
}

/**
 * The secrets (name to value) that are set but shorter than the minimum. Only the name and the
 * length are returned, never the value, so the result is safe to log. A missing secret is not
 * reported here: the required-variable check already stops the server for that.
 */
export function shortSecrets(
  secrets: Record<string, string | undefined>,
  minimum: number = MIN_SECRET_LENGTH
): ShortSecret[] {
  const short: ShortSecret[] = [];
  for (const [name, value] of Object.entries(secrets)) {
    if (value && value.length < minimum) {
      short.push({ name, length: value.length });
    }
  }
  return short;
}

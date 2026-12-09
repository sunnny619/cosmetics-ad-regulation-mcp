async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Compares secrets through fixed-length hashes without short-circuiting on a matching prefix. */
export async function secretMatches(provided: string, expected: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(provided), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left[i] ^ right[i];
  return difference === 0;
}

/** A configured key must be 32–512 characters without whitespace; anything else fails closed. */
export function validKey(key: string | undefined): key is string {
  return typeof key === 'string' && key.length >= 32 && key.length <= 512 && !/\s/.test(key);
}

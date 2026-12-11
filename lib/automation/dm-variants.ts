/**
 * Rotating DM text (MBH-342).
 *
 * Sending the identical DM to many people is the main remaining way an account
 * gets flagged as spam. A campaign can hold several DM texts in `dmMessages`;
 * each send picks one at random. `dmMessage` stays the first variant so every
 * place that shows "the" DM (campaign list, imports, templates) keeps working,
 * and a campaign with no variants sends `dmMessage` exactly as before.
 */

export const MAX_DM_VARIANTS = 10;

export interface DmVariantSource {
  dmMessage: string;
  dmMessages?: string[] | null;
}

export interface PickedDmVariant {
  message: string;
  /** Position in the campaign's variant list, starting at 0. */
  index: number;
}

/** The texts a campaign rotates through, blanks removed. Never empty. */
export function dmVariantPool(source: DmVariantSource): string[] {
  const variants = (source.dmMessages ?? [])
    .map((message) => message.trim())
    .filter(Boolean);
  return variants.length > 0 ? variants : [source.dmMessage];
}

export function pickDmVariant(
  source: DmVariantSource,
  random: () => number = Math.random
): PickedDmVariant {
  const pool = dmVariantPool(source);
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return { message: pool[index], index };
}

/**
 * Normalise variants coming from the campaign form or API: trimmed, blanks and
 * exact duplicates dropped, capped at MAX_DM_VARIANTS. Returns the list to
 * store and the `dmMessage` (first variant) to keep alongside it.
 */
export function normalizeDmVariants(
  dmMessage: string,
  dmMessages: string[] | undefined
): { dmMessage: string; dmMessages: string[] } {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of dmMessages ?? []) {
    const message = raw.trim();
    if (!message || seen.has(message)) continue;
    seen.add(message);
    list.push(message);
    if (list.length >= MAX_DM_VARIANTS) break;
  }
  if (list.length === 0) return { dmMessage, dmMessages: [] };
  return { dmMessage: list[0], dmMessages: list };
}

// Fields being edited while what is saved changes elsewhere (another tab, an imported setup).

/** What is in the fields: like what is saved, or as typed where that can't be read. */
export type Draft<T> = { [K in keyof T]: T[K] | string };

/**
 * The fields once `saved` has replaced `base`: a field without an edit follows, an edited one keeps its edit.
 * The `together` fields only make sense as a set (a broker and its password, a bot and its chat): when one of
 * them changed elsewhere, all of them are taken from there, so an edit never ends up with the wrong one.
 */
export function rebase<T extends object>(draft: Draft<T>, base: T, saved: T, together: (keyof T)[] = []): Draft<T> {
  const next = { ...draft };
  for (const k of Object.keys(saved) as (keyof T)[]) if (draft[k] === base[k]) next[k] = saved[k];
  if (together.some((k) => saved[k] !== base[k])) for (const k of together) next[k] = saved[k];
  return next;
}

/** Whether the fields differ from what is saved. */
export const differs = <T extends object>(draft: Draft<T>, base: T) => (Object.keys(base) as (keyof T)[]).some((k) => draft[k] !== base[k]);

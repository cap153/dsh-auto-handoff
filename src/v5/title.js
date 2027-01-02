// Normalize for validation only. Never rewrite the model's sidebar label.
export function isSafeTitle(title) {
  if (typeof title !== 'string' || !/^.{1,16}$/u.test(title) || /\p{Default_Ignorable_Code_Point}/u.test(title)) return false
  const s = title.normalize('NFKC')
  if (!/\p{L}/u.test(s) || !/^[\p{L}\p{M}\p{N} +、,。().-]+$/u.test(s) || /\.(?!\p{Nd})/u.test(s)) return false
  // Ignore short v-prefixed versions before checking IDs across separators.
  const ids = s.replace(/\bv\d{1,3}(?:\.\d{1,3}){1,2}(?![.\d])/gi, 'v').replace(/[^\p{L}\p{Nd}]/gu, '')
  return !/\p{Nd}{6}/u.test(ids)
}

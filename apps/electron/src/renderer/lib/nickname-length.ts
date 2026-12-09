/**
 * 昵称长度计算：按 Unicode 字符（码点）计数，而非 UTF-16 码元。
 *
 * HTML `maxLength` 按 UTF-16 码元计数，emoji 等增补平面字符会占 2 个单位；
 * 此处提供字符数口径供业务校验使用。
 */

/** 按码点计数昵称长度。 */
export function countNicknameCharacters(value: string): number {
  return Array.from(value).length
}

/** 昵称是否合法：非空且字符数不超过上限。 */
export function isNicknameValid(value: string, maxLength: number): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && countNicknameCharacters(trimmed) <= maxLength
}

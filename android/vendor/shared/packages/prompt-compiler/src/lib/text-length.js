// Match [...text].length without allocating an array for every chapter.
export function codePointLength(text) {
  let count = text.length
  const pairs = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g
  while (pairs.test(text)) count--
  return count
}

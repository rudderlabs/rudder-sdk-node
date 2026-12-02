export { md5Hex } from './md5.js';

const TRAILING_SLASHES_REGEX = /\/+$/;
const objectToString = Object.prototype.toString;

export function isString(value: unknown): value is string {
  return (
    typeof value === 'string' ||
    (typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      objectToString.call(value) === '[object String]')
  );
}

export function removeTrailingSlash(value: string): string {
  return String(value).replace(TRAILING_SLASHES_REGEX, '');
}

export function joinList(
  items: readonly string[],
  conjunction: string = 'and',
  separator: string = ', ',
): string {
  if (items.length < 2) {
    return items[0] || '';
  }

  const isOxford = conjunction.slice(0, 2) === separator;
  let connector = conjunction;
  if (!isOxford) {
    connector = ` ${conjunction}`;
  } else if (items.length === 2) {
    connector = conjunction.slice(1);
  }

  return `${items.slice(0, -1).join(separator)}${connector} ${items[items.length - 1]}`;
}

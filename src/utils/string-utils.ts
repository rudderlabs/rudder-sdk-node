import { createHash } from 'crypto';

const TRAILING_SLASHES_REGEX = /\/+$/;

export function isString(value: unknown): value is string {
  return typeof value === 'string' || value instanceof String;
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

export function md5Hex(input: string): string {
  return createHash('md5').update(input).digest('hex');
}

const objectToString = Object.prototype.toString;

const NODE_TYPE_ELEMENT = 1;
const DOM_PROPERTIES_TO_CHECK = [
  'innerHTML',
  'ownerDocument',
  'style',
  'attributes',
  'nodeValue',
] as const;

function isHtmlElement(value: object): boolean {
  const candidate = value as Record<string, unknown>;
  return (
    candidate.nodeType === NODE_TYPE_ELEMENT &&
    typeof candidate.nodeName === 'string' &&
    DOM_PROPERTIES_TO_CHECK.every((property) => property in candidate)
  );
}

/**
 * Returns a normalized runtime type string matching legacy `component-type` semantics.
 */
export function valueType(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null) {
    return 'null';
  }
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (Array.isArray(value)) {
    return 'array';
  }

  switch (objectToString.call(value)) {
    case '[object Date]':
      return 'date';
    case '[object RegExp]':
      return 'regexp';
    case '[object Arguments]':
      return 'arguments';
    case '[object Error]':
      return 'error';
    default:
      break;
  }

  if (typeof value === 'object') {
    if (isHtmlElement(value)) {
      return 'element';
    }
    if (value instanceof Uint8Array && value.constructor?.name === 'Buffer') {
      return 'buffer';
    }
  }

  const candidate = value as { valueOf?: () => unknown };
  const unboxed =
    typeof candidate.valueOf === 'function'
      ? (candidate.valueOf() ?? Object.prototype.valueOf.call(value))
      : value;

  return typeof unboxed;
}

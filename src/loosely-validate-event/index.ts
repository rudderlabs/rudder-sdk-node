import assert from 'assert';
import { joinList } from '../utils/string-utils.js';
import { valueType } from '../utils/value-type.js';

// RudderStack messages can be a maximum of 32kb.
const MAX_SIZE = 32 * 1024;
const SENT_AT_SAMPLE = new Date(0);
/** @internal */
export const SENT_AT_FIELD_BYTES = Buffer.byteLength(`,"sentAt":${JSON.stringify(SENT_AT_SAMPLE)}`);

type RawEventRecord = Record<string, unknown>;

/** @internal */
export interface ValidateEventOptions {
  skipSize?: boolean;
}

/**
 * Validate a "track" event.
 */
function validateTrackEvent(event: RawEventRecord): void {
  assert(event.anonymousId || event.userId, 'You must pass either an "anonymousId" or a "userId".');
  assert(event.event, 'You must pass an "event".');
}

/**
 * Validate a "group" event.
 */
function validateGroupEvent(event: RawEventRecord): void {
  assert(event.anonymousId || event.userId, 'You must pass either an "anonymousId" or a "userId".');
  assert(event.groupId, 'You must pass a "groupId".');
}

/**
 * Validate a "identify" event.
 */
function validateIdentifyEvent(event: RawEventRecord): void {
  assert(event.anonymousId || event.userId, 'You must pass either an "anonymousId" or a "userId".');
}

/**
 * Validate a "page" event.
 */
function validatePageEvent(event: RawEventRecord): void {
  assert(event.anonymousId || event.userId, 'You must pass either an "anonymousId" or a "userId".');
}

/**
 * Validate a "screen" event.
 */
function validateScreenEvent(event: RawEventRecord): void {
  assert(event.anonymousId || event.userId, 'You must pass either an "anonymousId" or a "userId".');
}

/**
 * Validate an "alias" event.
 */
function validateAliasEvent(event: RawEventRecord): void {
  assert(event.userId, 'You must pass a "userId".');
  assert(event.previousId, 'You must pass a "previousId".');
}

/**
 * Validation rules.
 */
const genericValidationRules: Record<string, string | readonly string[]> = {
  anonymousId: ['string', 'number'],
  category: 'string',
  context: 'object',
  event: 'string',
  groupId: ['string', 'number'],
  integrations: 'object',
  name: 'string',
  previousId: ['string', 'number'],
  timestamp: 'date',
  userId: ['string', 'number'],
  type: 'string',
};

/**
 * Validate an event object.
 */
function validateGenericEvent(event: unknown, skipSize: boolean): asserts event is RawEventRecord {
  assert(valueType(event) === 'object', 'You must pass a message object.');
  const record = event as RawEventRecord;
  if (!skipSize) {
    // Flush writes sentAt on every event. An ISO timestamp uses the same bytes as this sample.
    const json = JSON.stringify({ ...record, sentAt: SENT_AT_SAMPLE });
    // Strings are variable byte encoded, so json.length is not sufficient.
    assert(Buffer.byteLength(json, 'utf8') < MAX_SIZE, 'Your message must be < 32kb.');
  }

  Object.keys(genericValidationRules).forEach((key) => {
    const val = record[key];
    if (val) {
      const ruleDef = genericValidationRules[key];
      const rule = Array.isArray(ruleDef) ? ruleDef : [ruleDef];
      const a = rule[0] === 'object' ? 'an' : 'a';
      assert(rule.includes(valueType(val)), `"${key}" must be ${a} ${joinList(rule, 'or')}.`);
    }
  });
}

/** @internal */
export function isOversizedBeforeFlush(event: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(event), 'utf8') >= MAX_SIZE;
}

/**
 * Validate an event.
 *
 * @internal
 */
export function looselyValidateEvent(
  event: unknown,
  evType?: string,
  { skipSize = false }: ValidateEventOptions = {},
): void {
  validateGenericEvent(event, skipSize);
  const eventType = evType || (event.type as string | undefined);
  assert(eventType, 'You must pass an event type.');

  switch (eventType) {
    case 'track':
      validateTrackEvent(event);
      return;
    case 'group':
      validateGroupEvent(event);
      return;
    case 'identify':
      validateIdentifyEvent(event);
      return;
    case 'page':
      validatePageEvent(event);
      return;
    case 'screen':
      validateScreenEvent(event);
      return;
    case 'alias':
      validateAliasEvent(event);
      return;
    default:
      assert(false, `Invalid event type: "${eventType}"`);
  }
}

/** @internal */
export default looselyValidateEvent;

/**
 * Plain-object detection and copy-on-write recursive stripping of own
 * enumerable `undefined`-valued properties.
 *
 * Kept dependency-free (imports only `./serialization-tag.js`) so it can be
 * shared by JSON Schema validation, client/batch/transaction write paths,
 * Firestore Standard/Enterprise backends, and SQLite/Cloudflare Workers
 * bundles without pulling in `@google-cloud/firestore` or Node builtins.
 */

import { isTaggedValue } from './serialization-tag.js';

/**
 * Returns `true` for plain JS objects (`Object.prototype` or `null`
 * prototype) that are not firegraph tagged serialization envelopes.
 *
 * Non-plain objects — arrays, `Date`, Firestore `Timestamp`/`GeoPoint`/
 * `VectorValue`/`DocumentReference`/`FieldValue`, `Uint8Array`, `Buffer`,
 * `Map`, `Set`, `RegExp`, custom class instances, and tagged
 * `__firegraph_ser__` objects — return `false` and are preserved untouched.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  if (isTaggedValue(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively omit own enumerable properties whose value is `undefined` on
 * plain objects (including plain objects nested inside arrays) without
 * mutating caller input.
 *
 * Uses copy-on-write structural sharing: when no `undefined` property is
 * encountered anywhere in a value's subtree, the original reference is
 * returned directly with zero object/array allocations.
 *
 * Direct `undefined` elements inside arrays (e.g. `[1, undefined, 3]`) are
 * preserved as-is, and non-plain objects (`Date`, Firestore `Timestamp`,
 * `Uint8Array`, custom classes, tagged `__firegraph_ser__` objects, and
 * `DELETE_FIELD` symbols) are returned by exact reference.
 */
export function stripUndefinedProperties(value: Record<string, unknown>): Record<string, unknown>;
export function stripUndefinedProperties(value: unknown): unknown;
export function stripUndefinedProperties(value: unknown): unknown {
  return stripUndefinedInner(value, undefined);
}

function createPlainTarget(isNullProto: boolean): Record<string, unknown> {
  return isNullProto ? (Object.create(null) as Record<string, unknown>) : {};
}

function setPlainProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  isNullProto: boolean,
): void {
  if (!isNullProto && key === '__proto__') {
    Object.defineProperty(target, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function stripUndefinedInner(value: unknown, seen: Set<object> | undefined): unknown {
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    if (seen?.has(value)) return value;
    const nextSeen = seen ?? new Set<object>();
    nextSeen.add(value);
    try {
      let out: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) continue;
        const item = value[i];
        const normalized = stripUndefinedInner(item, nextSeen);
        if (normalized !== item) {
          if (out === undefined) {
            out = new Array(value.length);
            for (let j = 0; j < i; j++) {
              if (j in value) out[j] = value[j];
            }
          }
          out[i] = normalized;
        } else if (out !== undefined) {
          out[i] = item;
        }
      }
      return out ?? value;
    } finally {
      nextSeen.delete(value);
    }
  }

  if (!isPlainObject(value)) return value;
  if (seen?.has(value)) return value;

  const nextSeen = seen ?? new Set<object>();
  nextSeen.add(value);
  try {
    const isNullProto = Object.getPrototypeOf(value) === null;
    const keys = Object.keys(value);
    let out: Record<string, unknown> | undefined;

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const propVal = value[key];
      if (propVal === undefined) {
        if (out === undefined) {
          out = createPlainTarget(isNullProto);
          for (let j = 0; j < i; j++) {
            const prevKey = keys[j];
            setPlainProperty(out, prevKey, value[prevKey], isNullProto);
          }
        }
        continue;
      }

      const normalized = stripUndefinedInner(propVal, nextSeen);
      if (normalized !== propVal) {
        if (out === undefined) {
          out = createPlainTarget(isNullProto);
          for (let j = 0; j < i; j++) {
            const prevKey = keys[j];
            setPlainProperty(out, prevKey, value[prevKey], isNullProto);
          }
        }
        setPlainProperty(out, key, normalized, isNullProto);
      } else if (out !== undefined) {
        setPlainProperty(out, key, propVal, isNullProto);
      }
    }

    return out ?? value;
  } finally {
    nextSeen.delete(value);
  }
}

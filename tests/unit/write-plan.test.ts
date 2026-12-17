/**
 * Unit tests for the write-plan helpers — `flattenPatch`, `DELETE_FIELD`,
 * `assertNoDeleteSentinels`, `assertSafePath`, `assertUpdatePayloadExclusive`.
 *
 * The integration suite in `tests/integration/write-semantics.test.ts`
 * covers cross-backend behaviour. This file pins down the lower-level
 * payload-flattening contract that every backend depends on.
 */

import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import { isPlainObject, stripUndefinedProperties } from '../../src/internal/normalize.js';
import { SERIALIZATION_TAG } from '../../src/internal/serialization-tag.js';
import {
  assertNoDeleteSentinels,
  assertSafePath,
  assertUpdatePayloadExclusive,
  DELETE_FIELD,
  deleteField,
  flattenPatch,
  isDeleteSentinel,
} from '../../src/internal/write-plan.js';

describe('deleteField sentinel', () => {
  it('returns the same Symbol every call', () => {
    expect(deleteField()).toBe(DELETE_FIELD);
    expect(deleteField()).toBe(deleteField());
  });

  it('isDeleteSentinel recognises only the sentinel', () => {
    expect(isDeleteSentinel(DELETE_FIELD)).toBe(true);
    expect(isDeleteSentinel(deleteField())).toBe(true);
    expect(isDeleteSentinel(undefined)).toBe(false);
    expect(isDeleteSentinel(null)).toBe(false);
    expect(isDeleteSentinel({})).toBe(false);
    expect(isDeleteSentinel(Symbol('other'))).toBe(false);
  });
});

describe('flattenPatch — primitives & objects', () => {
  it('flattens shallow primitives', () => {
    const ops = flattenPatch({ a: 1, b: 'two', c: true, d: null });
    expect(ops).toEqual([
      { path: ['a'], value: 1, delete: false },
      { path: ['b'], value: 'two', delete: false },
      { path: ['c'], value: true, delete: false },
      { path: ['d'], value: null, delete: false },
    ]);
  });

  it('recurses into nested plain objects', () => {
    const ops = flattenPatch({ a: { b: { c: 1, d: 2 } } });
    expect(ops).toEqual([
      { path: ['a', 'b', 'c'], value: 1, delete: false },
      { path: ['a', 'b', 'd'], value: 2, delete: false },
    ]);
  });

  it('skips undefined keys entirely (no op generated)', () => {
    const ops = flattenPatch({ a: 1, b: undefined, c: 3 });
    expect(ops).toEqual([
      { path: ['a'], value: 1, delete: false },
      { path: ['c'], value: 3, delete: false },
    ]);
  });

  it('preserves null as a real terminal write', () => {
    const ops = flattenPatch({ a: null });
    expect(ops).toEqual([{ path: ['a'], value: null, delete: false }]);
  });

  it('arrays are terminal — never recursed into', () => {
    const ops = flattenPatch({ tags: ['a', 'b'], scores: [1, 2] });
    expect(ops).toEqual([
      { path: ['tags'], value: ['a', 'b'], delete: false },
      { path: ['scores'], value: [1, 2], delete: false },
    ]);
  });

  it('empty objects at the root produce no ops', () => {
    expect(flattenPatch({})).toEqual([]);
  });

  it('empty objects at a non-root key produce a terminal empty-object op', () => {
    const ops = flattenPatch({ meta: {} });
    expect(ops).toEqual([{ path: ['meta'], value: {}, delete: false }]);
  });
});

describe('flattenPatch — DELETE_FIELD sentinel', () => {
  it('emits a delete op at the right path', () => {
    const ops = flattenPatch({ a: deleteField() });
    expect(ops).toEqual([{ path: ['a'], value: undefined, delete: true }]);
  });

  it('emits a delete op deep in the tree', () => {
    const ops = flattenPatch({ profile: { settings: { theme: deleteField() } } });
    expect(ops).toEqual([
      { path: ['profile', 'settings', 'theme'], value: undefined, delete: true },
    ]);
  });

  it('throws when the entire payload is the sentinel', () => {
    expect(() => flattenPatch(deleteField() as unknown as Record<string, unknown>)).toThrow(
      /cannot be the entire update payload/,
    );
  });

  it('rejects a sentinel embedded as an array element', () => {
    expect(() => flattenPatch({ tags: [deleteField()] })).toThrow(
      /sentinel at index 0 inside an array/,
    );
  });

  it('rejects a sentinel inside a nested array', () => {
    expect(() => flattenPatch({ matrix: [[1, deleteField(), 3]] })).toThrow(/sentinel at index 1/);
  });

  it('rejects a sentinel inside an object inside an array', () => {
    expect(() => flattenPatch({ list: [{ a: deleteField() }] })).toThrow(
      /sentinel inside an array element/,
    );
  });

  it('rejects a sentinel deep inside an object inside an array', () => {
    expect(() => flattenPatch({ tags: [{ deep: { drop: deleteField() } }] })).toThrow(
      /sentinel inside an array element/,
    );
  });

  it('rejects a sentinel inside a nested array inside an object inside an array', () => {
    expect(() => flattenPatch({ list: [{ inner: [deleteField()] }] })).toThrow(
      /sentinel at index 0 inside an array/,
    );
  });
});

describe('flattenPatch — terminal special types', () => {
  it('treats tagged Firestore-type payloads as terminal (no recursion)', () => {
    const tagged = {
      [SERIALIZATION_TAG]: 'Timestamp',
      seconds: 1700000000,
      nanoseconds: 0,
    };
    const ops = flattenPatch({ ts: tagged });
    expect(ops).toEqual([{ path: ['ts'], value: tagged, delete: false }]);
  });

  it('class instances are terminal (Date)', () => {
    const d = new Date('2025-01-01T00:00:00Z');
    const ops = flattenPatch({ when: d });
    expect(ops).toEqual([{ path: ['when'], value: d, delete: false }]);
  });

  it('throws on non-plain root', () => {
    expect(() => flattenPatch(null as unknown as Record<string, unknown>)).toThrow(
      /must be a plain object/,
    );
    expect(() => flattenPatch([] as unknown as Record<string, unknown>)).toThrow(
      /must be a plain object/,
    );
    expect(() => flattenPatch(42 as unknown as Record<string, unknown>)).toThrow(
      /must be a plain object/,
    );
  });
});

describe('flattenPatch — arbitrary object keys (escaped, not rejected)', () => {
  it('accepts keys starting with a digit (nanoid map keys)', () => {
    expect(flattenPatch({ '4f9Kq_2bN': 1 })).toEqual([
      { path: ['4f9Kq_2bN'], value: 1, delete: false },
    ]);
  });

  it('accepts keys starting with a hyphen', () => {
    expect(flattenPatch({ '-abc': 1 })).toEqual([{ path: ['-abc'], value: 1, delete: false }]);
  });

  it('accepts keys with dots as a single literal segment', () => {
    expect(flattenPatch({ 'a.b': 1 })).toEqual([{ path: ['a.b'], value: 1, delete: false }]);
  });

  it('accepts keys with brackets and whitespace', () => {
    expect(flattenPatch({ 'a[0]': 1, 'first name': 2 })).toEqual([
      { path: ['a[0]'], value: 1, delete: false },
      { path: ['first name'], value: 2, delete: false },
    ]);
  });

  it('accepts kebab/snake/camel identifiers', () => {
    expect(() =>
      flattenPatch({ camelCase: 1, snake_case: 2, 'kebab-case': 3, _under: 4 }),
    ).not.toThrow();
  });

  it('accepts arbitrary keys deep in the tree (nested map keyed by generated id)', () => {
    expect(flattenPatch({ holds: { '4f9Kq_2bN': { userId: 'u1' } } })).toEqual([
      { path: ['holds', '4f9Kq_2bN', 'userId'], value: 'u1', delete: false },
    ]);
  });

  it('still rejects empty-string keys', () => {
    expect(() => flattenPatch({ '': 1 })).toThrow(/empty object key/);
  });

  it('still rejects empty-string keys deep in the tree', () => {
    expect(() => flattenPatch({ a: { '': 1 } })).toThrow(/empty object key/);
  });

  it('rejects a literal SERIALIZATION_TAG key on a plain object', () => {
    expect(() =>
      flattenPatch({ [SERIALIZATION_TAG]: 'not-a-known-type', other: 1 } as Record<
        string,
        unknown
      >),
    ).toThrow(/literal `__firegraph_ser__` key/);
  });

  it('rejects a literal SERIALIZATION_TAG key nested inside a plain object', () => {
    expect(() =>
      flattenPatch({ wrapper: { [SERIALIZATION_TAG]: 42 } } as Record<string, unknown>),
    ).toThrow(/literal `__firegraph_ser__` key/);
  });
});

describe('assertSafePath', () => {
  it('accepts safe paths', () => {
    expect(() => assertSafePath(['a', 'b_c', 'd-e', '_f'])).not.toThrow();
  });

  it('accepts arbitrary non-empty keys (dots, digits, brackets, whitespace)', () => {
    expect(() => assertSafePath(['a', 'b.c', '1abc', 'a[0]', 'first name'])).not.toThrow();
  });

  it('rejects empty-string segments', () => {
    expect(() => assertSafePath([''])).toThrow(/empty object key/);
    expect(() => assertSafePath(['a', '', 'b'])).toThrow(/empty object key/);
  });
});

describe('assertUpdatePayloadExclusive', () => {
  it('accepts replaceData alone', () => {
    expect(() => assertUpdatePayloadExclusive({ replaceData: { a: 1 } })).not.toThrow();
  });

  it('accepts dataOps alone', () => {
    expect(() => assertUpdatePayloadExclusive({ dataOps: [] })).not.toThrow();
  });

  it('accepts an empty payload', () => {
    expect(() => assertUpdatePayloadExclusive({})).not.toThrow();
  });

  it('throws when both are present', () => {
    expect(() => assertUpdatePayloadExclusive({ replaceData: {}, dataOps: [] })).toThrow(
      /cannot specify both/,
    );
  });
});

describe('assertNoDeleteSentinels', () => {
  it('accepts plain payloads', () => {
    expect(() =>
      assertNoDeleteSentinels({ a: 1, b: { c: 'x', d: [1, 2] } }, 'replaceNode'),
    ).not.toThrow();
  });

  it('accepts null / undefined values', () => {
    expect(() => assertNoDeleteSentinels({ a: null, b: undefined }, 'replaceNode')).not.toThrow();
  });

  it('rejects sentinel at root level', () => {
    expect(() => assertNoDeleteSentinels({ a: deleteField() }, 'replaceNode')).toThrow(
      /replaceNode payload contains a deleteField\(\) sentinel/,
    );
  });

  it('rejects sentinel deep in the tree', () => {
    expect(() => assertNoDeleteSentinels({ a: { b: { c: deleteField() } } }, 'putNode')).toThrow(
      /putNode payload contains a deleteField\(\) sentinel/,
    );
  });

  it('rejects sentinel inside an array', () => {
    expect(() => assertNoDeleteSentinels({ list: [1, deleteField(), 3] }, 'replaceEdge')).toThrow(
      /replaceEdge payload contains a deleteField\(\) sentinel/,
    );
  });

  it('does not recurse into tagged Firestore-type payloads', () => {
    const tagged = {
      [SERIALIZATION_TAG]: 'Timestamp',
      seconds: 1700000000,
      nanoseconds: 0,
    };
    expect(() => assertNoDeleteSentinels({ ts: tagged }, 'replaceNode')).not.toThrow();
  });

  it('does not recurse into class instances (Date)', () => {
    expect(() => assertNoDeleteSentinels({ when: new Date() }, 'replaceNode')).not.toThrow();
  });

  it('still rejects deleteField() alongside undefined properties', () => {
    expect(() =>
      assertNoDeleteSentinels(
        { opt: undefined, nested: { skip: undefined, drop: deleteField() } },
        'putNode',
      ),
    ).toThrow(/putNode payload contains a deleteField\(\) sentinel/);
    expect(() =>
      assertNoDeleteSentinels(
        { list: [{ keep: 1, opt: undefined, drop: deleteField() }] },
        'putEdge',
      ),
    ).toThrow(/putEdge payload contains a deleteField\(\) sentinel/);
  });
});

describe('isPlainObject and stripUndefinedProperties', () => {
  it('distinguishes plain objects from non-plain values', () => {
    class CustomClass {
      a = 1;
    }
    const tagged = { [SERIALIZATION_TAG]: 'Timestamp', seconds: 1, nanoseconds: 0 };

    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);

    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject('str')).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(true)).toBe(false);
    expect(isPlainObject(DELETE_FIELD)).toBe(false);
    expect(isPlainObject([1, 2])).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(Timestamp.fromMillis(1700000000000))).toBe(false);
    expect(isPlainObject(new Uint8Array([1, 2]))).toBe(false);
    expect(isPlainObject(new Map())).toBe(false);
    expect(isPlainObject(new Set())).toBe(false);
    expect(isPlainObject(/abc/)).toBe(false);
    expect(isPlainObject(new CustomClass())).toBe(false);
    expect(isPlainObject(tagged)).toBe(false);
  });

  it('returns the exact same reference (zero-allocation copy-on-write) when no undefined properties exist', () => {
    const clean = {
      name: 'Alex',
      profile: { city: 'Rome' },
      items: [{ id: 1 }, { id: 2 }],
      when: new Date('2026-04-24T10:00:00Z'),
    };
    expect(stripUndefinedProperties(clean)).toBe(clean);
  });

  it('recursively omits undefined properties on plain objects and objects inside arrays without mutating caller input', () => {
    class CustomHolder {
      label = 'x';
      optional: string | undefined = undefined;
    }

    const when = new Date('2026-04-24T10:00:00Z');
    const ts = Timestamp.fromMillis(1700000000000);
    const bytes = new Uint8Array([9, 8, 7]);
    const custom = new CustomHolder();
    const tagged = { [SERIALIZATION_TAG]: 'Timestamp', seconds: 1700000000, nanoseconds: 0 };

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.keep = 'yes';
    nullProto.drop = undefined;

    const input: Record<string, unknown> = {
      topUndefined: undefined,
      name: 'Alex',
      nullVal: null,
      when,
      ts,
      bytes,
      custom,
      tagged,
      sentinel: DELETE_FIELD,
      nullProto,
      nested: {
        city: undefined,
        deep: { ok: true, skip: undefined },
      },
      items: [
        { label: 'A', note: undefined },
        { label: 'B', inner: [{ x: 1, y: undefined }] },
      ],
      directArrayUndefined: [1, undefined, 3],
    };

    const result = stripUndefinedProperties(input);

    expect(result).not.toBe(input);
    expect('topUndefined' in result).toBe(false);
    expect(result.name).toBe('Alex');
    expect(result.nullVal).toBeNull();
    expect(result.when).toBe(when);
    expect(result.ts).toBe(ts);
    expect(result.bytes).toBe(bytes);
    expect(result.custom).toBe(custom);
    expect('optional' in (result.custom as CustomHolder)).toBe(true);
    expect(result.tagged).toBe(tagged);
    expect(result.sentinel).toBe(DELETE_FIELD);

    const resultNullProto = result.nullProto as Record<string, unknown>;
    expect(Object.getPrototypeOf(resultNullProto)).toBeNull();
    expect(resultNullProto.keep).toBe('yes');
    expect('drop' in resultNullProto).toBe(false);

    expect(result.nested).toEqual({ deep: { ok: true } });
    expect(result.items).toEqual([{ label: 'A' }, { label: 'B', inner: [{ x: 1 }] }]);
    // Direct undefined array elements stay undefined (never dropped or coerced to null).
    expect(result.directArrayUndefined).toEqual([1, undefined, 3]);
    expect(1 in (result.directArrayUndefined as unknown[])).toBe(true);

    // Caller input untouched.
    expect('topUndefined' in input).toBe(true);
    expect('drop' in nullProto).toBe(true);
    expect('city' in (input.nested as Record<string, unknown>)).toBe(true);
    expect('note' in (input.items as Record<string, unknown>[])[0]).toBe(true);
  });

  it('normalizes shared DAG branches everywhere and terminates safely on circular references', () => {
    const shared = { keep: 1, drop: undefined };
    const dag = { left: shared, right: shared };
    const normalizedDag = stripUndefinedProperties(dag);
    expect(normalizedDag).toEqual({ left: { keep: 1 }, right: { keep: 1 } });

    const cyclicObj: Record<string, unknown> = { keep: 'ok', drop: undefined };
    cyclicObj.self = cyclicObj;
    const normalizedCyclic = stripUndefinedProperties(cyclicObj);
    expect(normalizedCyclic.keep).toBe('ok');
    expect('drop' in normalizedCyclic).toBe(false);
    expect(normalizedCyclic.self).toBe(cyclicObj);

    const cyclicArr: unknown[] = [{ a: 1, b: undefined }];
    cyclicArr.push(cyclicArr);
    const normalizedArr = stripUndefinedProperties(cyclicArr) as unknown[];
    expect(normalizedArr[0]).toEqual({ a: 1 });
    expect(normalizedArr[1]).toBe(cyclicArr);
  });

  it('preserves own __proto__ properties safely without mutating the target prototype', () => {
    const src = JSON.parse('{"__proto__":{"polluted":true},"keep":1}') as Record<string, unknown>;
    src.drop = undefined;
    const out = stripUndefinedProperties(src);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true });
    expect('drop' in out).toBe(false);
  });
});

describe('flattenPatch — undefined normalization parity', () => {
  it('returns no ops for an all-undefined nested object (never emits a destructive {} wipe)', () => {
    expect(flattenPatch({ meta: { city: undefined } })).toEqual([]);
    expect(flattenPatch({ meta: { a: undefined, deep: { b: undefined } }, keep: 1 })).toEqual([
      { path: ['keep'], value: 1, delete: false },
    ]);
  });

  it('strips undefined plain-object properties inside terminal arrays without mutating caller input', () => {
    const input = {
      items: [
        { a: 1, b: undefined },
        { a: 2, nested: { c: undefined, d: 'ok' } },
      ],
    };
    const ops = flattenPatch(input);
    expect(ops).toEqual([
      {
        path: ['items'],
        value: [{ a: 1 }, { a: 2, nested: { d: 'ok' } }],
        delete: false,
      },
    ]);
    expect('b' in input.items[0]).toBe(true);
    expect('c' in (input.items[1].nested as Record<string, unknown>)).toBe(true);
  });

  it('still rejects deleteField() inside arrays alongside undefined properties', () => {
    expect(() => flattenPatch({ items: [{ a: deleteField(), b: undefined }] })).toThrow(
      /sentinel inside an array element/,
    );
  });

  it('preserves deleteField() alongside undefined properties on plain objects', () => {
    const ops = flattenPatch({
      drop: deleteField(),
      skip: undefined,
      nested: { keep: 'yes', omit: undefined, gone: deleteField() },
    });
    expect(ops).toEqual([
      { path: ['drop'], value: undefined, delete: true },
      { path: ['nested', 'keep'], value: 'yes', delete: false },
      { path: ['nested', 'gone'], value: undefined, delete: true },
    ]);
  });
});

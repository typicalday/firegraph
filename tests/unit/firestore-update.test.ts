/**
 * Unit tests for `buildFirestoreUpdateArgs` — the pure helper that turns an
 * `UpdatePayload` into the variadic argument list for Firestore's
 * `DocumentReference.update(field, value, …)` overload.
 *
 * The key behaviour under test: deep-path ops are addressed with
 * `FieldPath('data', …segments)` literal segments rather than a dotted
 * `data.a.b` string. That makes exotic object keys (digit-leading,
 * hyphens, dots, brackets, whitespace) address the literal key instead of
 * being reparsed by Firestore's dotted-path syntax. Verified here without a
 * live Firestore — the function is pure given a `db` handle (only used to
 * reconstruct tagged types inside `replaceData`).
 */

import type { Firestore } from '@google-cloud/firestore';
import { FieldPath, FieldValue, GeoPoint, Timestamp } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import { createGraphClient } from '../../src/client.js';
import { createFirestoreEnterpriseBackend } from '../../src/firestore-enterprise/backend.js';
import { createFirestoreStandardBackend } from '../../src/firestore-standard/backend.js';
import { buildFirestoreUpdateArgs } from '../../src/internal/firestore-update.js';
import { isPlainObject } from '../../src/internal/normalize.js';
import { SERIALIZATION_TAG } from '../../src/internal/serialization-tag.js';
import { deleteField, flattenPatch } from '../../src/internal/write-plan.js';
import { createRegistry } from '../../src/registry.js';

const db = {} as Firestore;

describe('buildFirestoreUpdateArgs — dataOps', () => {
  it('stamps updatedAt as a trailing serverTimestamp field/value pair', () => {
    const args = buildFirestoreUpdateArgs({ dataOps: flattenPatch({ status: 'active' }) }, db);
    const idx = args.indexOf('updatedAt');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect((args[idx + 1] as FieldValue).isEqual(FieldValue.serverTimestamp())).toBe(true);
  });

  it('addresses a shallow op via FieldPath(data, key)', () => {
    const args = buildFirestoreUpdateArgs({ dataOps: flattenPatch({ status: 'active' }) }, db);
    expect(args[0]).toBeInstanceOf(FieldPath);
    expect((args[0] as FieldPath).isEqual(new FieldPath('data', 'status'))).toBe(true);
    expect(args[1]).toBe('active');
  });

  it('addresses a deep exotic key via literal FieldPath segments (no dotted reparse)', () => {
    const args = buildFirestoreUpdateArgs(
      { dataOps: flattenPatch({ holds: { '4f9Kq_2bN': { userId: 'u1' } } }) },
      db,
    );
    expect(
      (args[0] as FieldPath).isEqual(new FieldPath('data', 'holds', '4f9Kq_2bN', 'userId')),
    ).toBe(true);
    expect(args[1]).toBe('u1');
  });

  it('keeps a dotted key as a single literal segment', () => {
    const args = buildFirestoreUpdateArgs({ dataOps: flattenPatch({ 'a.b': 1 }) }, db);
    expect((args[0] as FieldPath).isEqual(new FieldPath('data', 'a.b'))).toBe(true);
  });

  it('emits FieldValue.delete() for a deleteField() op', () => {
    const args = buildFirestoreUpdateArgs(
      { dataOps: flattenPatch({ obsolete: deleteField() }) },
      db,
    );
    expect((args[0] as FieldPath).isEqual(new FieldPath('data', 'obsolete'))).toBe(true);
    expect((args[1] as FieldValue).isEqual(FieldValue.delete())).toBe(true);
  });

  it('stamps v as a top-level string field when provided', () => {
    const args = buildFirestoreUpdateArgs({ dataOps: flattenPatch({ a: 1 }), v: 3 }, db);
    const idx = args.indexOf('v');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe(3);
  });
});

describe('buildFirestoreUpdateArgs — replaceData', () => {
  it('sets the whole data field via the string "data" key', () => {
    const args = buildFirestoreUpdateArgs({ replaceData: { name: 'x' } }, db);
    expect(args[0]).toBe('data');
    expect(args[1]).toEqual({ name: 'x' });
  });

  it('rejects combining replaceData and dataOps', () => {
    expect(() => buildFirestoreUpdateArgs({ replaceData: {}, dataOps: [] }, db)).toThrow(
      /cannot specify both/,
    );
  });

  it('strips undefined plain-object properties while preserving reconstructed Timestamp/GeoPoint and Date', () => {
    const when = new Date('2026-04-24T10:00:00Z');
    const bytes = new Uint8Array([4, 5, 6]);
    const replaceData: Record<string, unknown> = {
      name: 'Alex',
      weight: undefined,
      when,
      bytes,
      ts: { [SERIALIZATION_TAG]: 'Timestamp', seconds: 1700000000, nanoseconds: 500 },
      geo: { [SERIALIZATION_TAG]: 'GeoPoint', latitude: 46.5, longitude: 11.8 },
      profile: { firstName: 'Alex', city: undefined },
      stops: [{ label: 'Start', note: undefined }],
    };

    const args = buildFirestoreUpdateArgs({ replaceData }, db);
    expect(args[0]).toBe('data');
    const payload = args[1] as Record<string, unknown>;

    expect('weight' in payload).toBe(false);
    expect(payload.name).toBe('Alex');
    expect(payload.when).toBe(when);
    expect(payload.bytes).toBe(bytes);
    expect(payload.ts).toBeInstanceOf(Timestamp);
    expect((payload.ts as Timestamp).seconds).toBe(1700000000);
    expect((payload.ts as Timestamp).nanoseconds).toBe(500);
    expect(payload.geo).toBeInstanceOf(GeoPoint);
    expect((payload.geo as GeoPoint).latitude).toBe(46.5);
    expect(payload.profile).toEqual({ firstName: 'Alex' });
    expect(payload.stops).toEqual([{ label: 'Start' }]);

    // Caller input not mutated.
    expect('weight' in replaceData).toBe(true);
    expect('city' in (replaceData.profile as Record<string, unknown>)).toBe(true);
  });

  it('strips undefined inside terminal arrays/objects in dataOps, skips undefined ops, and preserves FieldValue.delete()', () => {
    const args = buildFirestoreUpdateArgs(
      {
        dataOps: [
          { path: ['skip'], value: undefined, delete: false },
          { path: ['stops'], value: [{ label: 'A', note: undefined }], delete: false },
          { path: ['obsolete'], value: undefined, delete: true },
        ],
      },
      db,
    );

    expect((args[0] as FieldPath).isEqual(new FieldPath('data', 'stops'))).toBe(true);
    expect(args[1]).toEqual([{ label: 'A' }]);
    expect((args[2] as FieldPath).isEqual(new FieldPath('data', 'obsolete'))).toBe(true);
    expect((args[3] as FieldValue).isEqual(FieldValue.delete())).toBe(true);
    expect(args[4]).toBe('updatedAt');
  });
});

// ---------------------------------------------------------------------------
// Firestore Standard & Enterprise backend write-path normalization tests
// ---------------------------------------------------------------------------

interface CapturedSet {
  source: 'doc' | 'batch' | 'tx';
  docId: string;
  data: Record<string, unknown>;
  options?: { merge?: boolean };
}

interface CapturedUpdate {
  source: 'doc' | 'batch' | 'tx';
  docId: string;
  args: unknown[];
}

function makeStubFirestore() {
  const sets: CapturedSet[] = [];
  const updates: CapturedUpdate[] = [];

  const stubDb = {
    collection: (_path: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
          sets.push({ source: 'doc', docId, data, options });
        },
        update: async (...args: unknown[]) => {
          updates.push({ source: 'doc', docId, args });
        },
        delete: async () => {},
        get: async () => ({ exists: false, data: () => undefined }),
      }),
    }),
    batch: () => ({
      set: (ref: { id: string }, data: Record<string, unknown>, options?: { merge?: boolean }) => {
        sets.push({ source: 'batch', docId: ref.id, data, options });
      },
      update: (ref: { id: string }, ...args: unknown[]) => {
        updates.push({ source: 'batch', docId: ref.id, args });
      },
      delete: () => {},
      commit: async () => {},
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const tx = {
        get: async () => ({ exists: false, data: () => undefined }),
        set: (
          ref: { id: string },
          data: Record<string, unknown>,
          options?: { merge?: boolean },
        ) => {
          sets.push({ source: 'tx', docId: ref.id, data, options });
        },
        update: (ref: { id: string }, ...args: unknown[]) => {
          updates.push({ source: 'tx', docId: ref.id, args });
        },
        delete: () => {},
      };
      return fn(tx);
    },
  } as unknown as Firestore;

  return { stubDb, sets, updates };
}

function assertNoUndefinedOwnProperties(value: unknown, path = '$'): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoUndefinedOwnProperties(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    expect(value[key], `unexpected undefined property at ${path}.${key}`).not.toBeUndefined();
    assertNoUndefinedOwnProperties(value[key], `${path}.${key}`);
  }
}

describe.each([
  {
    edition: 'Firestore Standard',
    createBackend: (stubDb: Firestore) => createFirestoreStandardBackend(stubDb, 'graph'),
  },
  {
    edition: 'Firestore Enterprise',
    createBackend: (stubDb: Firestore) =>
      createFirestoreEnterpriseBackend(stubDb, 'graph', { defaultQueryMode: 'classic' }),
  },
])('$edition — cross-path undefined property normalization', ({ createBackend }) => {
  const athleteSchema = {
    type: 'object',
    required: ['profile'],
    properties: {
      athleteWeightKg: { type: 'number' },
      recordedAt: { type: 'object' },
      syncedAt: { type: 'object' },
      avatar: { type: 'object' },
      profile: {
        type: 'object',
        required: ['firstName'],
        properties: {
          firstName: { type: 'string' },
          city: { type: 'string' },
        },
        additionalProperties: false,
      },
      stops: {
        type: 'array',
        items: {
          type: 'object',
          required: ['label'],
          properties: {
            label: { type: 'string' },
            note: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  };

  const edgeSchema = {
    type: 'object',
    required: ['role'],
    properties: {
      role: { type: 'string' },
      note: { type: 'string' },
      createdAt: { type: 'object' },
    },
    additionalProperties: false,
  };

  const registry = createRegistry([
    { aType: 'athlete', axbType: 'is', bType: 'athlete', jsonSchema: athleteSchema },
    { aType: 'athlete', axbType: 'knows', bType: 'athlete', jsonSchema: edgeSchema },
  ]);

  it('normalizes putNode/putEdge/replaceNode/replaceEdge/updateNode/updateEdge, batch, and transaction payloads while preserving non-plain instances and deleteField()', async () => {
    const { stubDb, sets, updates } = makeStubFirestore();
    const backend = createBackend(stubDb);
    const client = createGraphClient(backend, { registry });

    const recordedAt = new Date('2026-04-24T10:00:00Z');
    const syncedAt = Timestamp.fromMillis(1700000000000);
    const avatar = new Uint8Array([1, 2, 3]);

    const nodeInput = {
      athleteWeightKg: undefined,
      recordedAt,
      syncedAt,
      avatar,
      profile: { firstName: 'Alex', city: undefined },
      stops: [{ label: 'Start', note: undefined }],
    };
    const edgeInput = { role: 'coach', note: undefined, createdAt: recordedAt };

    await client.putNode('athlete', 'a1', nodeInput);
    await client.putEdge('athlete', 'a1', 'knows', 'athlete', 'a2', edgeInput);
    await client.replaceNode('athlete', 'a1', nodeInput);
    await client.replaceEdge('athlete', 'a1', 'knows', 'athlete', 'a2', edgeInput);

    await client.updateNode('a1', {
      athleteWeightKg: undefined,
      profile: { city: undefined },
      stops: [{ label: 'Mid', note: undefined }],
      obsolete: deleteField(),
    });
    await client.updateEdge('a1', 'knows', 'a2', {
      note: undefined,
      obsolete: deleteField(),
    });

    const batch = client.batch();
    await batch.putNode('athlete', 'b1', nodeInput);
    await batch.putEdge('athlete', 'b1', 'knows', 'athlete', 'a2', edgeInput);
    await batch.replaceNode('athlete', 'b1', nodeInput);
    await batch.replaceEdge('athlete', 'b1', 'knows', 'athlete', 'a2', edgeInput);
    await batch.updateNode('b1', {
      stops: [{ label: 'Batch', note: undefined }],
      obsolete: deleteField(),
    });
    await batch.updateEdge('b1', 'knows', 'a2', {
      note: undefined,
      role: 'mentor',
      obsolete: deleteField(),
    });
    await batch.commit();

    await client.runTransaction(async (tx) => {
      await tx.putNode('athlete', 't1', nodeInput);
      await tx.putEdge('athlete', 't1', 'knows', 'athlete', 'a2', edgeInput);
      await tx.replaceNode('athlete', 't1', nodeInput);
      await tx.replaceEdge('athlete', 't1', 'knows', 'athlete', 'a2', edgeInput);
      await tx.updateNode('t1', {
        stops: [{ label: 'Tx', note: undefined }],
        obsolete: deleteField(),
      });
      await tx.updateEdge('t1', 'knows', 'a2', {
        note: undefined,
        role: 'captain',
        obsolete: deleteField(),
      });
    });

    // Direct backend.setDoc caller without GraphClient wrapper also strips undefined.
    await backend.setDoc(
      'direct1',
      {
        aType: 'athlete',
        aUid: 'direct1',
        axbType: 'is',
        bType: 'athlete',
        bUid: 'direct1',
        data: { athleteWeightKg: undefined, profile: { firstName: 'Direct', city: undefined } },
      },
      'merge',
    );

    // Every captured set() payload must have zero undefined own properties.
    expect(sets).toHaveLength(13);
    for (const s of sets) {
      assertNoUndefinedOwnProperties(s.data);
    }

    // Verify first node set preserved exact Date/Timestamp/Uint8Array instances.
    const firstNodeData = sets[0].data.data as Record<string, unknown>;
    expect(firstNodeData.recordedAt).toBe(recordedAt);
    expect(firstNodeData.syncedAt).toBe(syncedAt);
    expect(firstNodeData.avatar).toBe(avatar);
    expect(firstNodeData.profile).toEqual({ firstName: 'Alex' });
    expect(firstNodeData.stops).toEqual([{ label: 'Start' }]);

    // Verify direct backend.setDoc stripped undefined properties too.
    const directData = sets[sets.length - 1].data.data as Record<string, unknown>;
    expect(directData).toEqual({ profile: { firstName: 'Direct' } });

    // Every captured update() payload must have zero undefined own properties,
    // no destructive empty `{}` op for `{ profile: { city: undefined } }`,
    // and valid FieldValue.delete() sentinels.
    expect(updates).toHaveLength(6);
    for (const u of updates) {
      for (let i = 1; i < u.args.length; i += 2) {
        expect(u.args[i]).not.toBeUndefined();
        assertNoUndefinedOwnProperties(u.args[i]);
      }
    }

    // Check doc updateNode had stops normalized, no profile op, and obsolete deleteField().
    const docNodeUpdate = updates[0].args;
    expect((docNodeUpdate[0] as FieldPath).isEqual(new FieldPath('data', 'stops'))).toBe(true);
    expect(docNodeUpdate[1]).toEqual([{ label: 'Mid' }]);
    expect((docNodeUpdate[2] as FieldPath).isEqual(new FieldPath('data', 'obsolete'))).toBe(true);
    expect((docNodeUpdate[3] as FieldValue).isEqual(FieldValue.delete())).toBe(true);

    // Caller inputs must not have been mutated.
    expect('athleteWeightKg' in nodeInput).toBe(true);
    expect('city' in nodeInput.profile).toBe(true);
    expect('note' in nodeInput.stops[0]).toBe(true);
    expect('note' in edgeInput).toBe(true);
  });

  it('still rejects deleteField() on put*/replace* even alongside undefined properties', async () => {
    const { stubDb } = makeStubFirestore();
    const client = createGraphClient(createBackend(stubDb), { registry });

    await expect(
      client.putNode('athlete', 'a1', {
        athleteWeightKg: undefined,
        profile: { firstName: 'Alex', city: deleteField() },
      }),
    ).rejects.toThrow(/deleteField\(\) sentinel/);

    await expect(
      client.replaceNode('athlete', 'a1', {
        athleteWeightKg: undefined,
        profile: { firstName: 'Alex', city: deleteField() },
      }),
    ).rejects.toThrow(/deleteField\(\) sentinel/);

    await expect(
      client.putEdge('athlete', 'a1', 'knows', 'athlete', 'a2', {
        role: 'coach',
        note: undefined,
        drop: deleteField(),
      }),
    ).rejects.toThrow(/deleteField\(\) sentinel/);

    await expect(
      client.replaceEdge('athlete', 'a1', 'knows', 'athlete', 'a2', {
        role: 'coach',
        note: undefined,
        drop: deleteField(),
      }),
    ).rejects.toThrow(/deleteField\(\) sentinel/);
  });
});

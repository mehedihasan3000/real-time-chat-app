import {
  KEY_BACKUP_ARCHIVE_FORMAT,
  KEY_BACKUP_MAX_RETAINED_VERSIONS,
  KEY_BACKUP_SCHEMA_VERSION,
  type KeyBackupRecordView,
  type KeyBackupUploadRequest,
  type KeyBackupVersionSummary,
} from "@chat/contracts";

/**
 * Opaque encrypted key-backup archive store (`P2-17`, `DEC-003`, `FR-SEC-011`,
 * `FR-SEC-012`, `FR-PRIV-002`).
 *
 * Security invariants:
 * - Stores ONLY opaque client-side AES-256-GCM ciphertext, per-archive salt/IV,
 *   canonical authenticated manifest (AAD), and version metadata.
 * - Never receives, stores, or processes the 256-bit recovery key or plaintext.
 * - Enforces strict owner-only access (`userId` derived from server principal).
 * - Enforces monotonic `archiveVersion` progression per user (rejects rollback
 *   or conflicting version overwrites with `VERSION_ROLLBACK` / `IDEMPOTENCY_CONFLICT`).
 * - Retains the last `maxRetainedVersions` (default `5`) valid versions so a
 *   bad upload never destroys a prior last-good archive (`DEC-003` §4.2).
 */

export interface StoredKeyBackupRecord {
  userId: string;
  backupId: string;
  kid: string;
  deviceId: string;
  format: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  archiveVersion: number;
  schemaVersion: typeof KEY_BACKUP_SCHEMA_VERSION;
  salt: string;
  iv: string;
  manifestCanonical: string;
  ciphertext: string;
  manifestSha256: string;
  ciphertextBytes: number;
  createdAt: string;
}

export type KeyBackupUploadResult =
  | {
      ok: true;
      record: StoredKeyBackupRecord;
      idempotent: boolean;
      prunedBackupIds: string[];
    }
  | {
      ok: false;
      code: "VERSION_ROLLBACK" | "IDEMPOTENCY_CONFLICT";
      latestVersion: number;
    };

export interface KeyBackupListResult {
  items: StoredKeyBackupRecord[];
  latestVersion: number;
  maxRetainedVersions: number;
}

export interface KeyBackupStore {
  upload(
    userId: string,
    request: KeyBackupUploadRequest,
    ciphertextBytes: number,
    now?: Date,
  ): Promise<KeyBackupUploadResult>;
  listOwn(userId: string, limit?: number): Promise<KeyBackupListResult>;
  getOwn(userId: string, backupId: string): Promise<StoredKeyBackupRecord | null>;
  getLatestOwn(userId: string): Promise<StoredKeyBackupRecord | null>;
  deleteOwn(userId: string, backupId: string): Promise<boolean>;
  deleteAllForUser(userId: string): Promise<number>;
}

export function toKeyBackupVersionSummary(record: StoredKeyBackupRecord): KeyBackupVersionSummary {
  return {
    id: record.backupId,
    backupId: record.backupId,
    kid: record.kid,
    deviceId: record.deviceId,
    format: record.format,
    archiveVersion: record.archiveVersion,
    schemaVersion: record.schemaVersion,
    manifestSha256: record.manifestSha256,
    ciphertextBytes: record.ciphertextBytes,
    createdAt: record.createdAt,
  };
}

export function toKeyBackupRecordView(record: StoredKeyBackupRecord): KeyBackupRecordView {
  return {
    ...toKeyBackupVersionSummary(record),
    salt: record.salt,
    iv: record.iv,
    manifestCanonical: record.manifestCanonical,
    ciphertext: record.ciphertext,
  };
}

export class MemoryKeyBackupStore implements KeyBackupStore {
  private readonly recordsByUser = new Map<string, Map<string, StoredKeyBackupRecord>>();
  private readonly highestVersionByUser = new Map<string, number>();
  private readonly maxRetainedVersions: number;

  constructor(options: { maxRetainedVersions?: number } = {}) {
    this.maxRetainedVersions = Math.max(
      1,
      options.maxRetainedVersions ?? KEY_BACKUP_MAX_RETAINED_VERSIONS,
    );
  }

  async upload(
    userId: string,
    request: KeyBackupUploadRequest,
    ciphertextBytes: number,
    now = new Date(),
  ): Promise<KeyBackupUploadResult> {
    let userMap = this.recordsByUser.get(userId);
    if (!userMap) {
      userMap = new Map();
      this.recordsByUser.set(userId, userMap);
    }

    const latestVersion = this.highestVersionByUser.get(userId) ?? 0;

    // Exact idempotent replay check on backupId.
    const existing = userMap.get(request.backupId);
    if (existing) {
      if (
        existing.archiveVersion === request.archiveVersion &&
        existing.manifestSha256 === request.manifestSha256 &&
        existing.ciphertext === request.ciphertext &&
        existing.salt === request.salt &&
        existing.iv === request.iv
      ) {
        return {
          ok: true,
          record: { ...existing },
          idempotent: true,
          prunedBackupIds: [],
        };
      }
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        latestVersion,
      };
    }

    // Strict monotonic archiveVersion enforcement prevents rollback attacks.
    if (request.archiveVersion <= latestVersion) {
      return {
        ok: false,
        code: "VERSION_ROLLBACK",
        latestVersion,
      };
    }

    const record: StoredKeyBackupRecord = {
      userId,
      backupId: request.backupId,
      kid: request.kid,
      deviceId: request.deviceId,
      format: request.format,
      archiveVersion: request.archiveVersion,
      schemaVersion: request.schemaVersion,
      salt: request.salt,
      iv: request.iv,
      manifestCanonical: request.manifestCanonical,
      ciphertext: request.ciphertext,
      manifestSha256: request.manifestSha256,
      ciphertextBytes,
      createdAt: now.toISOString(),
    };

    userMap.set(record.backupId, record);
    this.highestVersionByUser.set(userId, record.archiveVersion);

    // Retain the newest `maxRetainedVersions` backups; prune oldest only after write.
    const prunedBackupIds: string[] = [];
    if (userMap.size > this.maxRetainedVersions) {
      const sorted = Array.from(userMap.values()).sort(
        (a, b) => b.archiveVersion - a.archiveVersion,
      );
      for (const stale of sorted.slice(this.maxRetainedVersions)) {
        userMap.delete(stale.backupId);
        prunedBackupIds.push(stale.backupId);
      }
    }

    return {
      ok: true,
      record: { ...record },
      idempotent: false,
      prunedBackupIds,
    };
  }

  async listOwn(userId: string, limit = this.maxRetainedVersions): Promise<KeyBackupListResult> {
    const userMap = this.recordsByUser.get(userId);
    const latestVersion = this.highestVersionByUser.get(userId) ?? 0;
    if (!userMap || userMap.size === 0) {
      return {
        items: [],
        latestVersion,
        maxRetainedVersions: this.maxRetainedVersions,
      };
    }
    const items = Array.from(userMap.values())
      .sort((a, b) => b.archiveVersion - a.archiveVersion)
      .slice(0, Math.max(1, limit))
      .map((r) => ({ ...r }));
    return {
      items,
      latestVersion,
      maxRetainedVersions: this.maxRetainedVersions,
    };
  }

  async getOwn(userId: string, backupId: string): Promise<StoredKeyBackupRecord | null> {
    const record = this.recordsByUser.get(userId)?.get(backupId);
    return record ? { ...record } : null;
  }

  async getLatestOwn(userId: string): Promise<StoredKeyBackupRecord | null> {
    const list = await this.listOwn(userId, 1);
    return list.items[0] ?? null;
  }

  async deleteOwn(userId: string, backupId: string): Promise<boolean> {
    const userMap = this.recordsByUser.get(userId);
    if (!userMap) return false;
    return userMap.delete(backupId);
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const userMap = this.recordsByUser.get(userId);
    if (!userMap) return 0;
    const count = userMap.size;
    userMap.clear();
    this.recordsByUser.delete(userId);
    return count;
  }
}

export interface MongoKeyBackupCollectionLike {
  findOne(
    filter: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<StoredKeyBackupRecord | null>;
  find(
    filter: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): {
    sort(spec: Record<string, 1 | -1>): {
      limit(n: number): { toArray(): Promise<StoredKeyBackupRecord[]> };
      toArray(): Promise<StoredKeyBackupRecord[]>;
    };
  };
  insertOne(
    doc: StoredKeyBackupRecord,
    options?: Record<string, unknown>,
  ): Promise<{ acknowledged: boolean }>;
  deleteOne(
    filter: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ deletedCount: number }>;
  deleteMany(
    filter: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ deletedCount: number }>;
}

/**
 * MongoDB adapter for the `key_backups` collection (`P1-04` schema catalogue,
 * `uniq_key_backup: { userId: 1, backupId: 1 }`, `key_backup_kid: { userId: 1, kid: 1 }`).
 */
export class MongoKeyBackupStore implements KeyBackupStore {
  private readonly maxRetainedVersions: number;

  constructor(
    private readonly collection: MongoKeyBackupCollectionLike,
    options: { maxRetainedVersions?: number } = {},
  ) {
    this.maxRetainedVersions = Math.max(
      1,
      options.maxRetainedVersions ?? KEY_BACKUP_MAX_RETAINED_VERSIONS,
    );
  }

  async upload(
    userId: string,
    request: KeyBackupUploadRequest,
    ciphertextBytes: number,
    now = new Date(),
  ): Promise<KeyBackupUploadResult> {
    const existing = await this.collection.findOne(
      { userId, backupId: request.backupId },
      { readConcern: { level: "majority" } },
    );
    const allOwn = await this.collection
      .find({ userId }, { readConcern: { level: "majority" } })
      .sort({ archiveVersion: -1 })
      .toArray();
    const latestVersion = allOwn[0]?.archiveVersion ?? 0;

    if (existing) {
      if (
        existing.archiveVersion === request.archiveVersion &&
        existing.manifestSha256 === request.manifestSha256 &&
        existing.ciphertext === request.ciphertext &&
        existing.salt === request.salt &&
        existing.iv === request.iv
      ) {
        return { ok: true, record: existing, idempotent: true, prunedBackupIds: [] };
      }
      return { ok: false, code: "IDEMPOTENCY_CONFLICT", latestVersion };
    }

    if (request.archiveVersion <= latestVersion) {
      return { ok: false, code: "VERSION_ROLLBACK", latestVersion };
    }

    const record: StoredKeyBackupRecord = {
      userId,
      backupId: request.backupId,
      kid: request.kid,
      deviceId: request.deviceId,
      format: request.format,
      archiveVersion: request.archiveVersion,
      schemaVersion: request.schemaVersion,
      salt: request.salt,
      iv: request.iv,
      manifestCanonical: request.manifestCanonical,
      ciphertext: request.ciphertext,
      manifestSha256: request.manifestSha256,
      ciphertextBytes,
      createdAt: now.toISOString(),
    };

    await this.collection.insertOne(record, { writeConcern: { w: "majority", j: true } });

    const prunedBackupIds: string[] = [];
    const combined = [record, ...allOwn].sort((a, b) => b.archiveVersion - a.archiveVersion);
    if (combined.length > this.maxRetainedVersions) {
      const toDelete = combined.slice(this.maxRetainedVersions).map((r) => r.backupId);
      await this.collection.deleteMany(
        { userId, backupId: { $in: toDelete } },
        { writeConcern: { w: "majority", j: true } },
      );
      prunedBackupIds.push(...toDelete);
    }

    return { ok: true, record, idempotent: false, prunedBackupIds };
  }

  async listOwn(userId: string, limit = this.maxRetainedVersions): Promise<KeyBackupListResult> {
    const items = await this.collection
      .find({ userId }, { readConcern: { level: "majority" } })
      .sort({ archiveVersion: -1 })
      .limit(Math.max(1, limit))
      .toArray();
    return {
      items,
      latestVersion: items[0]?.archiveVersion ?? 0,
      maxRetainedVersions: this.maxRetainedVersions,
    };
  }

  async getOwn(userId: string, backupId: string): Promise<StoredKeyBackupRecord | null> {
    return this.collection.findOne({ userId, backupId }, { readConcern: { level: "majority" } });
  }

  async getLatestOwn(userId: string): Promise<StoredKeyBackupRecord | null> {
    const list = await this.listOwn(userId, 1);
    return list.items[0] ?? null;
  }

  async deleteOwn(userId: string, backupId: string): Promise<boolean> {
    const res = await this.collection.deleteOne(
      { userId, backupId },
      { writeConcern: { w: "majority", j: true } },
    );
    return res.deletedCount > 0;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const res = await this.collection.deleteMany(
      { userId },
      { writeConcern: { w: "majority", j: true } },
    );
    return res.deletedCount;
  }
}

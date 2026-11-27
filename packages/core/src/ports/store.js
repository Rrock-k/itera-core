// StorePort — персистентность истории изменений, бэкапов и снапшотов файлов.
// Это НЕ рантайм проекта (fs/git/process), а окружение-зависимое хранилище:
// на хосте — JSON на диске (Gate data/), в браузере — IndexedDB/OPFS.
//
// Change-рекорды — полная история операций (уже сегодня самодостаточны);
// снапшоты base/proposed позволяют показать «что было / что станет» и откатить.

/**
 * @typedef {Object} ChangeRecord
 * @property {string} id
 * @property {string} payloadId    Внешний id команды (NNN-...).
 * @property {string} workspaceId
 * @property {'pending'|'applied'|'rejected'|'rolledback'} status
 * @property {number} createdAt
 * @property {Object} [meta]
 */

/**
 * @typedef {Object} ChangePackage
 * @property {Object} envelope     Исходный конверт команды.
 * @property {Object[]} sources    Исходные материалы (файлы/патчи).
 */

/**
 * @typedef {'base'|'proposed'|'diff'} SnapshotKind
 */

/**
 * @typedef {Object} StorePort
 * @property {(record: ChangeRecord, pkg: {envelope: Object, sources: Object[], artifacts?: Object}) => Promise<void>} createChange
 * @property {(record: ChangeRecord) => Promise<void>} saveChange
 * @property {(id: string) => Promise<ChangeRecord|null>} getChange
 * @property {(filter?: {status?: string, workspaceId?: string, limit?: number}) => Promise<ChangeRecord[]>} listChanges
 * @property {(id: string) => Promise<ChangePackage|null>} readPackage
 * @property {(changeId: string, path: string, kind: SnapshotKind) => Promise<string>} readSnapshot
 * @property {(backup: {id: string, changeId: string}, files: Array<{path: string, content: string}>) => Promise<void>} createBackup
 * @property {(backupId: string) => Promise<Object|null>} getBackup
 * @property {(backupId: string, path: string) => Promise<string>} readBackupFile
 * @property {(filter?: {projectId?: string, workspaceId?: string, limit?: number}) => Promise<Object[]>} listBackups
 * @property {(info: Object) => Promise<Object>} recordAppliedUpdate
 */

export {};

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { SessionSegmentEvents } from "../../session/types.ts";
import { formatSegmentForHistoryIndex } from "./cleaner.ts";
import {
  DEFAULT_EXTERNAL_READ_PAGE_CHARS,
  EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX,
  externalSourcePluginName,
  MAX_EXTERNAL_READ_PAGE_CHARS,
  parseExternalAgentFromSourcePlugin,
} from "./external/types.ts";
import type { ExternalAgentId, ExternalSyncStateRow } from "./external/types.ts";
import { assertSafeManagedPath, getHistoryDbPath, tokenizeZhEn } from "./storage.ts";
import {
  DEFAULT_HISTORY_DECAY_FLOOR,
  DEFAULT_HISTORY_HALF_LIFE_DAYS,
  MIND_PLUGIN_NAME,
} from "./types.ts";
import type {
  HistoryDocumentInput,
  HistoryIndexStats,
  HistoryReadDocOptions,
  HistoryReadDocResult,
  HistorySearchHit,
  HistorySearchOptions,
  HistorySearchScopeSummary,
  HistorySourceType,
} from "./types.ts";

const MAX_QUERY_CHARS = 256;
const MAX_QUERY_TOKENS = 16;
const MAX_OR_FALLBACK_TOKENS = 8;
const MAX_FTS_CANDIDATES = 64;
const DEFAULT_SEARCH_LIMIT = 6;
const MAX_SEARCH_LIMIT = 20;
const SNIPPET_WINDOW_CHARS = 320;
const WHITESPACE_RE = /\s+/;
const EXPLICIT_FTS_OPERATOR_RE = /"|(?<![A-Za-z0-9_])(?:OR|NOT)(?![A-Za-z0-9_])/;
const LINE_TIMESTAMP_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\]/gm;

function formatLocalMinute(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function extractDocumentIndexedTimeRange(
  rawBody: string,
  validFromMs: number,
): string | undefined {
  let first: string | undefined;
  let last: string | undefined;
  LINE_TIMESTAMP_RE.lastIndex = 0;
  for (const match of rawBody.matchAll(LINE_TIMESTAMP_RE)) {
    const label = match[1];
    if (!label) continue;
    if (first === undefined) first = label;
    last = label;
  }
  if (first !== undefined && last !== undefined) {
    return first === last ? first : `${first} ~ ${last}`;
  }
  return formatLocalMinute(validFromMs);
}

interface CandidateRow {
  readonly doc_id: string;
  readonly source_type: string;
  readonly source_plugin: string;
  readonly valid_from_ms: number;
  readonly source_ref: string;
  readonly title: string;
  readonly raw_body: string;
  readonly agent: string | null;
  readonly project: string | null;
  readonly raw_bm25: number;
}

interface StoredDocRow {
  readonly doc_id: string;
  readonly source_type: string;
  readonly source_plugin: string;
  readonly valid_from_ms: number;
  readonly source_ref: string;
  readonly title: string;
  readonly raw_body: string;
  readonly agent: string | null;
  readonly project: string | null;
}

interface SyncStateDbRow {
  readonly agent: string;
  readonly session_id: string;
  readonly doc_id: string;
  readonly candidate_path: string;
  readonly parser_version: number;
  readonly file_mtime_ms: number;
  readonly file_size: number;
  readonly meta_signature: string;
  readonly synced_at_ms: number;
  readonly valid_from_ms: number | null;
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function buildFtsMatchQuery(query: string): {
  readonly matchExpr: string;
  readonly orFallbackExpr: string | null;
  readonly orFallbackTokens: readonly string[];
  readonly tokens: readonly string[];
} | null {
  const clipped = query.trim().slice(0, MAX_QUERY_CHARS);
  if (clipped.length === 0) {
    return null;
  }
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of tokenizeZhEn(clipped)) {
    if (seen.has(token)) continue;
    seen.add(token);
    uniqueTokens.push(token);
    if (uniqueTokens.length >= MAX_QUERY_TOKENS) break;
  }
  if (uniqueTokens.length === 0) {
    return null;
  }
  const allowOrFallback =
    WHITESPACE_RE.test(clipped) &&
    !EXPLICIT_FTS_OPERATOR_RE.test(clipped) &&
    uniqueTokens.length >= 2;
  const orFallbackTokens = allowOrFallback
    ? uniqueTokens.slice(0, MAX_OR_FALLBACK_TOKENS)
    : [];
  return {
    matchExpr: uniqueTokens.map(escapeFtsToken).join(" "),
    orFallbackExpr:
      orFallbackTokens.length >= 2
        ? orFallbackTokens.map(escapeFtsToken).join(" OR ")
        : null,
    orFallbackTokens,
    tokens: uniqueTokens,
  };
}

function computeTimeDecay(validFromMs: number, nowMs: number): number {
  const ageMs = Math.max(0, nowMs - validFromMs);
  const ageDays = ageMs / (24 * 60 * 60 * 1000);
  const decayed = Math.pow(0.5, ageDays / DEFAULT_HISTORY_HALF_LIFE_DAYS);
  return Math.max(DEFAULT_HISTORY_DECAY_FLOOR, decayed);
}

const SESSION_MSG_HEADER_RE = /^\[\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})? \| (seg\d+#\d+)\] (?:User|Assistant): /;

function findTokenMatchOffset(text: string, tokenSet: ReadonlySet<string>): number {
  const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
  for (const seg of segmenter.segment(text)) {
    const piece = seg.segment.trim().toLowerCase();
    if (piece.length > 0 && tokenSet.has(piece)) {
      return seg.index;
    }
  }
  return -1;
}

function extractWindowSnippet(
  rawBody: string,
  tokens: readonly string[],
  sourceType: HistorySourceType,
): { readonly snippet: string; readonly anchor?: string } {
  if (rawBody.length === 0) {
    return { snippet: "" };
  }
  const tokenSet = new Set(tokens);

  if (sourceType === "session") {
    const lines = rawBody.split("\n");
    const blocks: { readonly anchor?: string; readonly text: string }[] = [];
    let currentAnchor: string | undefined;
    let currentLines: string[] = [];

    const flushBlock = (): void => {
      if (currentLines.length === 0) return;
      blocks.push({
        ...(currentAnchor ? { anchor: currentAnchor } : {}),
        text: currentLines.join("\n"),
      });
      currentAnchor = undefined;
      currentLines = [];
    };

    for (const line of lines) {
      const headerMatch = SESSION_MSG_HEADER_RE.exec(line);
      if (headerMatch?.[1]) {
        flushBlock();
        currentAnchor = `amadeus:${headerMatch[1]}`;
        currentLines.push(line);
      } else {
        currentLines.push(line);
      }
    }
    flushBlock();

    for (const block of blocks) {
      const hitOffset = findTokenMatchOffset(block.text, tokenSet);
      if (hitOffset >= 0) {
        const start = Math.max(0, hitOffset - Math.floor(SNIPPET_WINDOW_CHARS * 0.35));
        const end = Math.min(block.text.length, start + SNIPPET_WINDOW_CHARS);
        const prefix = start > 0 ? "..." : "";
        const suffix = end < block.text.length ? "..." : "";
        return {
          snippet: `${prefix}${block.text.slice(start, end).trim()}${suffix}`,
          ...(block.anchor ? { anchor: block.anchor } : {}),
        };
      }
    }
  }

  const hitIndex = findTokenMatchOffset(rawBody, tokenSet);
  if (hitIndex === -1) {
    const preview = rawBody.slice(0, SNIPPET_WINDOW_CHARS);
    return { snippet: rawBody.length > SNIPPET_WINDOW_CHARS ? `${preview}...` : preview };
  }
  const start = Math.max(0, hitIndex - Math.floor(SNIPPET_WINDOW_CHARS * 0.35));
  const end = Math.min(rawBody.length, start + SNIPPET_WINDOW_CHARS);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < rawBody.length ? "..." : "";
  return {
    snippet: `${prefix}${rawBody.slice(start, end).trim()}${suffix}`,
  };
}

export class MindHistoryIndex {
  private db: Database | null = null;
  private closed = false;

  private constructor(private readonly dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath, { create: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS history_docs (
          doc_id TEXT PRIMARY KEY,
          source_type TEXT NOT NULL,
          source_plugin TEXT NOT NULL,
          valid_from_ms INTEGER NOT NULL,
          source_ref TEXT NOT NULL,
          title TEXT NOT NULL,
          raw_body TEXT NOT NULL,
          agent TEXT,
          project TEXT
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(
          doc_id UNINDEXED,
          title_tokens,
          body_tokens
        );
        CREATE TABLE IF NOT EXISTS external_sync_state (
          agent TEXT NOT NULL,
          session_id TEXT NOT NULL,
          doc_id TEXT NOT NULL,
          candidate_path TEXT NOT NULL,
          parser_version INTEGER NOT NULL,
          file_mtime_ms INTEGER NOT NULL,
          file_size INTEGER NOT NULL,
          meta_signature TEXT NOT NULL DEFAULT '',
          synced_at_ms INTEGER NOT NULL,
          PRIMARY KEY (agent, session_id)
        );
      `);
      this.migrateSchema(db);
    } catch (error) {
      db.close(false);
      throw error;
    }
    this.db = db;
  }

  private migrateSchema(db: Database): void {
    const columns = db
      .query<{ readonly name: string }, []>("PRAGMA table_info(history_docs)")
      .all();
    const colSet = new Set(columns.map((col) => col.name));
    if (!colSet.has("agent")) {
      db.exec("ALTER TABLE history_docs ADD COLUMN agent TEXT;");
    }
    if (!colSet.has("project")) {
      db.exec("ALTER TABLE history_docs ADD COLUMN project TEXT;");
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_history_docs_source_agent ON history_docs(source_type, agent);",
    );
  }

  static async open(dataDir: string): Promise<MindHistoryIndex> {
    const dbPath = getHistoryDbPath(dataDir);
    const safePath = await assertSafeManagedPath(dataDir, dbPath);
    await assertSafeManagedPath(dataDir, `${dbPath}-wal`);
    await assertSafeManagedPath(dataDir, `${dbPath}-shm`);
    return new MindHistoryIndex(safePath);
  }

  get isOpen(): boolean {
    return !this.closed && this.db !== null;
  }

  private requireDb(): Database {
    if (this.closed || !this.db) {
      throw new Error(`历史索引已关闭: "${this.dbPath}"。`);
    }
    return this.db;
  }

  upsertDocuments(docs: readonly HistoryDocumentInput[]): number {
    if (docs.length === 0) return 0;
    const db = this.requireDb();

    const checkOwner = db.query<{ readonly source_plugin: string }, [string]>(
      "SELECT source_plugin FROM history_docs WHERE doc_id = ?1",
    );
    const deleteFts = db.query("DELETE FROM history_fts WHERE doc_id = ?1");
    const upsertMeta = db.query(`
      INSERT INTO history_docs (
        doc_id, source_type, source_plugin, valid_from_ms, source_ref, title, raw_body, agent, project
      )
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(doc_id) DO UPDATE SET
        source_type = excluded.source_type,
        valid_from_ms = excluded.valid_from_ms,
        source_ref = excluded.source_ref,
        title = excluded.title,
        raw_body = excluded.raw_body,
        agent = excluded.agent,
        project = excluded.project
    `);
    const insertFts = db.query(
      "INSERT INTO history_fts (doc_id, title_tokens, body_tokens) VALUES (?1, ?2, ?3)",
    );

    const tx = db.transaction((items: readonly HistoryDocumentInput[]) => {
      let count = 0;
      for (const doc of items) {
        const existing = checkOwner.get(doc.docId);
        if (existing && existing.source_plugin !== doc.sourcePlugin) {
          throw new Error(
            `文档 "${doc.docId}" 归属 "${existing.source_plugin}"，拒绝 "${doc.sourcePlugin}" 越权覆写。`,
          );
        }
        const titleTokens = tokenizeZhEn(doc.title).join(" ");
        const bodyTokens = tokenizeZhEn(doc.body).join(" ");
        deleteFts.run(doc.docId);
        upsertMeta.run(
          doc.docId,
          doc.sourceType,
          doc.sourcePlugin,
          Math.floor(doc.validFromMs),
          doc.sourceRef,
          doc.title,
          doc.body,
          doc.agent ?? null,
          doc.project ?? null,
        );
        insertFts.run(doc.docId, titleTokens, bodyTokens);
        count++;
      }
      return count;
    });

    return tx(docs);
  }

  upsertExternalSession(doc: HistoryDocumentInput, syncState: ExternalSyncStateRow): void {
    const db = this.requireDb();
    const checkOwner = db.query<{ readonly source_plugin: string }, [string]>(
      "SELECT source_plugin FROM history_docs WHERE doc_id = ?1",
    );
    const deleteFts = db.query("DELETE FROM history_fts WHERE doc_id = ?1");
    const upsertMeta = db.query(`
      INSERT INTO history_docs (
        doc_id, source_type, source_plugin, valid_from_ms, source_ref, title, raw_body, agent, project
      )
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(doc_id) DO UPDATE SET
        source_type = excluded.source_type,
        valid_from_ms = excluded.valid_from_ms,
        source_ref = excluded.source_ref,
        title = excluded.title,
        raw_body = excluded.raw_body,
        agent = excluded.agent,
        project = excluded.project
    `);
    const insertFts = db.query(
      "INSERT INTO history_fts (doc_id, title_tokens, body_tokens) VALUES (?1, ?2, ?3)",
    );
    const upsertState = db.query(`
      INSERT INTO external_sync_state (
        agent, session_id, doc_id, candidate_path, parser_version, file_mtime_ms, file_size, meta_signature, synced_at_ms
      )
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(agent, session_id) DO UPDATE SET
        doc_id = excluded.doc_id,
        candidate_path = excluded.candidate_path,
        parser_version = excluded.parser_version,
        file_mtime_ms = excluded.file_mtime_ms,
        file_size = excluded.file_size,
        meta_signature = excluded.meta_signature,
        synced_at_ms = excluded.synced_at_ms
    `);

    const titleTokens = tokenizeZhEn(doc.title).join(" ");
    const bodyTokens = tokenizeZhEn(doc.body).join(" ");

    const tx = db.transaction(() => {
      const existing = checkOwner.get(doc.docId);
      if (existing && existing.source_plugin !== doc.sourcePlugin) {
        throw new Error(
          `文档 "${doc.docId}" 归属 "${existing.source_plugin}"，拒绝 "${doc.sourcePlugin}" 越权覆写。`,
        );
      }
      deleteFts.run(doc.docId);
      upsertMeta.run(
        doc.docId,
        doc.sourceType,
        doc.sourcePlugin,
        Math.floor(doc.validFromMs),
        doc.sourceRef,
        doc.title,
        doc.body,
        doc.agent ?? null,
        doc.project ?? null,
      );
      insertFts.run(doc.docId, titleTokens, bodyTokens);
      upsertState.run(
        syncState.agent,
        syncState.sessionId,
        syncState.docId,
        syncState.candidatePath,
        syncState.parserVersion,
        Math.floor(syncState.fileMtimeMs),
        Math.floor(syncState.fileSize),
        syncState.metaSignature,
        Math.floor(syncState.syncedAtMs),
      );
    });

    tx();
  }

  removeExternalSession(agent: ExternalAgentId, sessionId: string, docId: string): boolean {
    const db = this.requireDb();
    const expectedPlugin = externalSourcePluginName(agent);
    const deleteMeta = db.query(
      "DELETE FROM history_docs WHERE doc_id = ?1 AND source_plugin = ?2",
    );
    const deleteFts = db.query("DELETE FROM history_fts WHERE doc_id = ?1");
    const deleteState = db.query(
      "DELETE FROM external_sync_state WHERE agent = ?1 AND session_id = ?2",
    );

    const tx = db.transaction(() => {
      const metaRes = deleteMeta.run(docId, expectedPlugin);
      if (metaRes.changes > 0) {
        deleteFts.run(docId);
      }
      const stateRes = deleteState.run(agent, sessionId);
      return metaRes.changes > 0 || stateRes.changes > 0;
    });

    return tx();
  }

  listExternalSyncStates(agent?: ExternalAgentId): ExternalSyncStateRow[] {
    const db = this.requireDb();
    const rows = agent
      ? db
          .query<SyncStateDbRow, [string]>(
            `
              SELECT
                s.agent, s.session_id, s.doc_id, s.candidate_path, s.parser_version,
                s.file_mtime_ms, s.file_size, s.meta_signature, s.synced_at_ms,
                d.valid_from_ms
              FROM external_sync_state s
              LEFT JOIN history_docs d ON d.doc_id = s.doc_id
              WHERE s.agent = ?1
            `,
          )
          .all(agent)
      : db
          .query<SyncStateDbRow, []>(
            `
              SELECT
                s.agent, s.session_id, s.doc_id, s.candidate_path, s.parser_version,
                s.file_mtime_ms, s.file_size, s.meta_signature, s.synced_at_ms,
                d.valid_from_ms
              FROM external_sync_state s
              LEFT JOIN history_docs d ON d.doc_id = s.doc_id
            `,
          )
          .all();

    const results: ExternalSyncStateRow[] = [];
    for (const row of rows) {
      if (row.agent !== "claude-code" && row.agent !== "codex" && row.agent !== "agy") {
        continue;
      }
      results.push({
        agent: row.agent,
        sessionId: row.session_id,
        docId: row.doc_id,
        candidatePath: row.candidate_path,
        parserVersion: row.parser_version,
        fileMtimeMs: row.file_mtime_ms,
        fileSize: row.file_size,
        metaSignature: row.meta_signature,
        syncedAtMs: row.synced_at_ms,
        ...(row.valid_from_ms !== null ? { validFromMs: row.valid_from_ms } : {}),
      });
    }
    return results;
  }

  removeDocuments(docIds: readonly string[], requiredSourcePlugin?: string): number {
    if (docIds.length === 0) return 0;
    const db = this.requireDb();
    const deleteMetaOwned = db.query(
      "DELETE FROM history_docs WHERE doc_id = ?1 AND source_plugin = ?2",
    );
    const deleteMetaAny = db.query("DELETE FROM history_docs WHERE doc_id = ?1");
    const deleteFts = db.query("DELETE FROM history_fts WHERE doc_id = ?1");

    const tx = db.transaction((ids: readonly string[]) => {
      let removed = 0;
      for (const id of ids) {
        const result = requiredSourcePlugin
          ? deleteMetaOwned.run(id, requiredSourcePlugin)
          : deleteMetaAny.run(id);
        if (result.changes > 0) {
          deleteFts.run(id);
          removed++;
        }
      }
      return removed;
    });

    return tx(docIds);
  }

  syncSealedSegments(
    segments: readonly SessionSegmentEvents[],
    trustedChannels?: ReadonlySet<string>,
  ): number {
    const db = this.requireDb();
    const existingRows = db
      .query<{ readonly doc_id: string }, []>(
        "SELECT doc_id FROM history_docs WHERE source_type = 'session'",
      )
      .all();
    const existingIds = new Set(existingRows.map((row) => row.doc_id));

    const toUpsert: HistoryDocumentInput[] = [];
    for (const seg of segments) {
      const isSealed = seg.sealed || seg.events.some((ev) => ev.type === "segment_sealed");
      if (!isSealed) continue;
      const docId = `session:seg${seg.segment}`;
      if (existingIds.has(docId)) continue;
      const formatted = formatSegmentForHistoryIndex(seg, trustedChannels);
      if (!formatted) continue;
      toUpsert.push({
        docId,
        sourceType: "session",
        sourcePlugin: MIND_PLUGIN_NAME,
        validFromMs: formatted.validFromMs,
        sourceRef: formatted.sourceRef,
        title: formatted.title,
        body: formatted.body,
      });
    }

    return this.upsertDocuments(toUpsert);
  }

  search(options: HistorySearchOptions): HistorySearchHit[] {
    const db = this.requireDb();
    const built = buildFtsMatchQuery(options.query);
    if (!built) {
      return [];
    }

    if (options.sourceTypes !== undefined && options.sourceTypes.length === 0) {
      return [];
    }

    const filterTypes =
      options.sourceTypes && options.sourceTypes.length > 0
        ? [...new Set(options.sourceTypes)]
        : null;

    if (options.agent && filterTypes && !filterTypes.includes("external_harness")) {
      return [];
    }

    if (
      options.agent &&
      options.allowedBuiltinExternalAgents !== undefined &&
      !options.allowedBuiltinExternalAgents.includes(options.agent)
    ) {
      return [];
    }

    const limit = Math.max(
      1,
      Math.min(MAX_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)),
    );
    const nowMs = options.nowMs ?? Date.now();

    const whereClauses: string[] = ["history_fts MATCH ?1"];
    const params: (string | number)[] = [built.matchExpr];
    const pushParam = (val: string | number): string => {
      params.push(val);
      return `?${params.length}`;
    };

    if (filterTypes) {
      const placeholders = filterTypes.map((item) => pushParam(item)).join(", ");
      whereClauses.push(`d.source_type IN (${placeholders})`);
    }

    if (options.allowedBuiltinExternalAgents !== undefined) {
      const prefixLike = `${escapeLikePattern(EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX)}%`;
      const prefixParam = pushParam(prefixLike);
      const docPrefixParam = pushParam("ext:%");
      const isBuiltinExpr = `(d.doc_id LIKE ${docPrefixParam} AND d.source_plugin LIKE ${prefixParam} ESCAPE '\\')`;
      if (options.allowedBuiltinExternalAgents.length === 0) {
        whereClauses.push(`NOT ${isBuiltinExpr}`);
      } else {
        const pluginPlaceholders = options.allowedBuiltinExternalAgents
          .map((agent) => pushParam(externalSourcePluginName(agent)))
          .join(", ");
        whereClauses.push(
          `(NOT ${isBuiltinExpr} OR d.source_plugin IN (${pluginPlaceholders}))`,
        );
      }
    }

    if (options.agent) {
      const agentParam = pushParam(options.agent);
      whereClauses.push(`d.agent = ${agentParam}`);
    }

    const projectFilter = options.project?.trim();
    if (projectFilter && projectFilter.length > 0) {
      const projParam = pushParam(`%${escapeLikePattern(projectFilter.toLowerCase())}%`);
      whereClauses.push(`LOWER(COALESCE(d.project, '')) LIKE ${projParam} ESCAPE '\\'`);
    }

    const limitParam = pushParam(MAX_FTS_CANDIDATES);
    const sql = `
      SELECT
        d.doc_id,
        d.source_type,
        d.source_plugin,
        d.valid_from_ms,
        d.source_ref,
        d.title,
        d.raw_body,
        d.agent,
        d.project,
        bm25(history_fts, 0.0, 2.0, 1.0) AS raw_bm25
      FROM history_fts
      JOIN history_docs d ON d.doc_id = history_fts.doc_id
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY raw_bm25 ASC
      LIMIT ${limitParam}
    `;

    const stmt = db.query<CandidateRow, (string | number)[]>(sql);
    let rows = stmt.all(...params);
    let usedOrFallback = false;
    let snippetTokens = built.tokens;
    if (rows.length === 0 && built.orFallbackExpr !== null) {
      params[0] = built.orFallbackExpr;
      const fallbackRows = stmt.all(...params);
      if (fallbackRows.length > 0) {
        rows = fallbackRows;
        usedOrFallback = true;
        snippetTokens = built.orFallbackTokens;
      }
    }

    const hits: HistorySearchHit[] = [];
    for (const row of rows) {
      const sourceType: HistorySourceType =
        row.source_type === "external_harness" ? "external_harness" : "session";
      const relevance = Math.max(0, -row.raw_bm25);
      const decay = computeTimeDecay(row.valid_from_ms, nowMs);
      const score = relevance * decay;
      const { snippet, anchor } = extractWindowSnippet(row.raw_body, snippetTokens, sourceType);
      const indexedTimeRange = extractDocumentIndexedTimeRange(row.raw_body, row.valid_from_ms);
      const totalChars = Array.from(row.raw_body).length;
      hits.push({
        docId: row.doc_id,
        sourceType,
        sourcePlugin: row.source_plugin,
        sourceRef: row.source_ref,
        title: row.title,
        validFromMs: row.valid_from_ms,
        ...(indexedTimeRange ? { indexedTimeRange } : {}),
        totalChars,
        snippet,
        ...(anchor ? { anchor } : {}),
        ...(row.agent ? { agent: row.agent } : {}),
        ...(row.project ? { project: row.project } : {}),
        score,
        ...(usedOrFallback ? { fallback: "or" as const } : {}),
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.validFromMs - a.validFromMs;
    });

    return hits.slice(0, limit);
  }

  readDocumentPage(
    docId: string,
    options?: HistoryReadDocOptions,
  ): HistoryReadDocResult | null {
    const db = this.requireDb();
    const row = db
      .query<StoredDocRow, [string]>(
        `
          SELECT doc_id, source_type, source_plugin, valid_from_ms, source_ref, title, raw_body, agent, project
          FROM history_docs
          WHERE doc_id = ?1
        `,
      )
      .get(docId);

    if (!row) {
      return null;
    }

    const isBuiltinDoc = row.doc_id.startsWith("ext:");
    const builtinAgent = isBuiltinDoc ? parseExternalAgentFromSourcePlugin(row.source_plugin) : null;
    if (
      builtinAgent &&
      options?.allowedBuiltinExternalAgents !== undefined &&
      !options.allowedBuiltinExternalAgents.includes(builtinAgent)
    ) {
      return null;
    }

    const chars = Array.from(row.raw_body);
    const totalChars = chars.length;
    const rawOffset = options?.offsetChars ?? 0;
    const offsetChars = Math.max(0, Math.min(totalChars, Math.floor(rawOffset)));
    const rawMax = options?.maxChars ?? DEFAULT_EXTERNAL_READ_PAGE_CHARS;
    const maxChars = Math.max(100, Math.min(MAX_EXTERNAL_READ_PAGE_CHARS, Math.floor(rawMax)));
    const end = Math.min(totalChars, offsetChars + maxChars);
    const content = chars.slice(offsetChars, end).join("");
    const returnedChars = end - offsetChars;
    const nextOffset = end < totalChars ? end : null;

    const indexedTimeRange = extractDocumentIndexedTimeRange(row.raw_body, row.valid_from_ms);

    return {
      docId: row.doc_id,
      sourceType: row.source_type === "external_harness" ? "external_harness" : "session",
      sourcePlugin: row.source_plugin,
      sourceRef: row.source_ref,
      title: row.title,
      validFromMs: row.valid_from_ms,
      ...(indexedTimeRange ? { indexedTimeRange } : {}),
      ...(row.agent ? { agent: row.agent } : {}),
      ...(row.project ? { project: row.project } : {}),
      offsetChars,
      returnedChars,
      totalChars,
      nextOffset,
      content,
    };
  }

  getSearchScopeSummary(
    options: Omit<HistorySearchOptions, "query" | "limit" | "nowMs">,
  ): HistorySearchScopeSummary {
    const db = this.requireDb();
    if (options.sourceTypes !== undefined && options.sourceTypes.length === 0) {
      return {
        totalDocuments: 0,
        sessionDocuments: 0,
        externalDocuments: 0,
        earliestTimeMs: null,
        latestTimeMs: null,
      };
    }

    const filterTypes =
      options.sourceTypes && options.sourceTypes.length > 0
        ? [...new Set(options.sourceTypes)]
        : null;

    if (options.agent && filterTypes && !filterTypes.includes("external_harness")) {
      return {
        totalDocuments: 0,
        sessionDocuments: 0,
        externalDocuments: 0,
        earliestTimeMs: null,
        latestTimeMs: null,
      };
    }

    if (
      options.agent &&
      options.allowedBuiltinExternalAgents !== undefined &&
      !options.allowedBuiltinExternalAgents.includes(options.agent)
    ) {
      return {
        totalDocuments: 0,
        sessionDocuments: 0,
        externalDocuments: 0,
        earliestTimeMs: null,
        latestTimeMs: null,
      };
    }

    const whereClauses: string[] = [];
    const params: (string | number)[] = [];
    const pushParam = (val: string | number): string => {
      params.push(val);
      return `?${params.length}`;
    };

    if (filterTypes) {
      const placeholders = filterTypes.map((item) => pushParam(item)).join(", ");
      whereClauses.push(`d.source_type IN (${placeholders})`);
    }

    if (options.allowedBuiltinExternalAgents !== undefined) {
      const prefixLike = `${escapeLikePattern(EXTERNAL_BUILTIN_SOURCE_PLUGIN_PREFIX)}%`;
      const prefixParam = pushParam(prefixLike);
      const docPrefixParam = pushParam("ext:%");
      const isBuiltinExpr = `(d.doc_id LIKE ${docPrefixParam} AND d.source_plugin LIKE ${prefixParam} ESCAPE '\\')`;
      if (options.allowedBuiltinExternalAgents.length === 0) {
        whereClauses.push(`NOT ${isBuiltinExpr}`);
      } else {
        const pluginPlaceholders = options.allowedBuiltinExternalAgents
          .map((agent) => pushParam(externalSourcePluginName(agent)))
          .join(", ");
        whereClauses.push(
          `(NOT ${isBuiltinExpr} OR d.source_plugin IN (${pluginPlaceholders}))`,
        );
      }
    }

    if (options.agent) {
      const agentParam = pushParam(options.agent);
      whereClauses.push(`d.agent = ${agentParam}`);
    }

    const projectFilter = options.project?.trim();
    if (projectFilter && projectFilter.length > 0) {
      const projParam = pushParam(`%${escapeLikePattern(projectFilter.toLowerCase())}%`);
      whereClauses.push(`LOWER(COALESCE(d.project, '')) LIKE ${projParam} ESCAPE '\\'`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const rows = db
      .query<
        {
          readonly source_type: string;
          readonly agent: string | null;
          readonly cnt: number;
          readonly min_ms: number | null;
          readonly max_ms: number | null;
        },
        (string | number)[]
      >(
        `
          SELECT
            d.source_type,
            d.agent,
            COUNT(*) AS cnt,
            MIN(d.valid_from_ms) AS min_ms,
            MAX(d.valid_from_ms) AS max_ms
          FROM history_docs d
          ${whereSql}
          GROUP BY d.source_type, d.agent
        `,
      )
      .all(...params);

    let sessionDocuments = 0;
    let externalDocuments = 0;
    const externalByAgent: Record<string, number> = {};
    let earliestTimeMs: number | null = null;
    let latestTimeMs: number | null = null;

    for (const row of rows) {
      if (row.source_type === "session") {
        sessionDocuments += row.cnt;
      } else if (row.source_type === "external_harness") {
        externalDocuments += row.cnt;
        const key = row.agent && row.agent.length > 0 ? row.agent : "plugin";
        externalByAgent[key] = (externalByAgent[key] ?? 0) + row.cnt;
      }
      if (row.min_ms !== null && Number.isFinite(row.min_ms) && row.min_ms > 0) {
        earliestTimeMs =
          earliestTimeMs === null ? row.min_ms : Math.min(earliestTimeMs, row.min_ms);
      }
      if (row.max_ms !== null && Number.isFinite(row.max_ms) && row.max_ms > 0) {
        latestTimeMs = latestTimeMs === null ? row.max_ms : Math.max(latestTimeMs, row.max_ms);
      }
    }

    return {
      totalDocuments: sessionDocuments + externalDocuments,
      sessionDocuments,
      externalDocuments,
      ...(Object.keys(externalByAgent).length > 0 ? { externalByAgent } : {}),
      earliestTimeMs,
      latestTimeMs,
    };
  }

  getStats(): HistoryIndexStats {
    const db = this.requireDb();
    const rows = db
      .query<{ readonly source_type: string; readonly agent: string | null; readonly cnt: number }, []>(
        "SELECT source_type, agent, COUNT(*) AS cnt FROM history_docs GROUP BY source_type, agent",
      )
      .all();
    let sessionDocuments = 0;
    let externalDocuments = 0;
    const externalByAgent: Record<string, number> = {};
    for (const row of rows) {
      if (row.source_type === "session") {
        sessionDocuments += row.cnt;
      } else if (row.source_type === "external_harness") {
        externalDocuments += row.cnt;
        const key = row.agent && row.agent.length > 0 ? row.agent : "plugin";
        externalByAgent[key] = (externalByAgent[key] ?? 0) + row.cnt;
      }
    }
    return {
      totalDocuments: sessionDocuments + externalDocuments,
      sessionDocuments,
      externalDocuments,
      ...(Object.keys(externalByAgent).length > 0 ? { externalByAgent } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const db = this.db;
    this.db = null;
    if (db) {
      db.close(false);
    }
  }
}

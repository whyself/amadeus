import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { SessionSegmentEvents } from "../../session/types.ts";
import { formatSegmentForHistoryIndex } from "./cleaner.ts";
import { assertSafeManagedPath, getHistoryDbPath, tokenizeZhEn } from "./storage.ts";
import {
  DEFAULT_HISTORY_DECAY_FLOOR,
  DEFAULT_HISTORY_HALF_LIFE_DAYS,
  MIND_PLUGIN_NAME,
} from "./types.ts";
import type {
  HistoryDocumentInput,
  HistoryIndexStats,
  HistorySearchHit,
  HistorySearchOptions,
  HistorySourceType,
} from "./types.ts";

const MAX_QUERY_CHARS = 256;
const MAX_QUERY_TOKENS = 16;
const MAX_FTS_CANDIDATES = 64;
const DEFAULT_SEARCH_LIMIT = 6;
const MAX_SEARCH_LIMIT = 20;
const SNIPPET_WINDOW_CHARS = 320;

interface CandidateRow {
  readonly doc_id: string;
  readonly source_type: string;
  readonly source_plugin: string;
  readonly valid_from_ms: number;
  readonly source_ref: string;
  readonly title: string;
  readonly raw_body: string;
  readonly raw_bm25: number;
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function buildFtsMatchQuery(query: string): {
  readonly matchExpr: string;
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
  return {
    matchExpr: uniqueTokens.map(escapeFtsToken).join(" "),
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
          raw_body TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(
          doc_id UNINDEXED,
          title_tokens,
          body_tokens
        );
      `);
    } catch (error) {
      db.close(false);
      throw error;
    }
    this.db = db;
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
      INSERT INTO history_docs (doc_id, source_type, source_plugin, valid_from_ms, source_ref, title, raw_body)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT(doc_id) DO UPDATE SET
        source_type = excluded.source_type,
        valid_from_ms = excluded.valid_from_ms,
        source_ref = excluded.source_ref,
        title = excluded.title,
        raw_body = excluded.raw_body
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
        );
        insertFts.run(doc.docId, titleTokens, bodyTokens);
        count++;
      }
      return count;
    });

    return tx(docs);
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

    const limit = Math.max(
      1,
      Math.min(MAX_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)),
    );
    const nowMs = options.nowMs ?? Date.now();
    const filterTypes =
      options.sourceTypes && options.sourceTypes.length > 0
        ? [...new Set(options.sourceTypes)]
        : null;

    let rows: CandidateRow[];
    if (filterTypes) {
      const placeholders = filterTypes.map((_, i) => `?${i + 3}`).join(", ");
      const sql = `
        SELECT
          d.doc_id,
          d.source_type,
          d.source_plugin,
          d.valid_from_ms,
          d.source_ref,
          d.title,
          d.raw_body,
          bm25(history_fts, 0.0, 2.0, 1.0) AS raw_bm25
        FROM history_fts
        JOIN history_docs d ON d.doc_id = history_fts.doc_id
        WHERE history_fts MATCH ?1
          AND d.source_type IN (${placeholders})
        ORDER BY raw_bm25 ASC
        LIMIT ?2
      `;
      rows = db
        .query<CandidateRow, (string | number)[]>(sql)
        .all(built.matchExpr, MAX_FTS_CANDIDATES, ...filterTypes);
    } else {
      const sql = `
        SELECT
          d.doc_id,
          d.source_type,
          d.source_plugin,
          d.valid_from_ms,
          d.source_ref,
          d.title,
          d.raw_body,
          bm25(history_fts, 0.0, 2.0, 1.0) AS raw_bm25
        FROM history_fts
        JOIN history_docs d ON d.doc_id = history_fts.doc_id
        WHERE history_fts MATCH ?1
        ORDER BY raw_bm25 ASC
        LIMIT ?2
      `;
      rows = db
        .query<CandidateRow, [string, number]>(sql)
        .all(built.matchExpr, MAX_FTS_CANDIDATES);
    }

    const hits: HistorySearchHit[] = [];
    for (const row of rows) {
      const sourceType: HistorySourceType =
        row.source_type === "external_harness" ? "external_harness" : "session";
      const relevance = Math.max(0, -row.raw_bm25);
      const decay = computeTimeDecay(row.valid_from_ms, nowMs);
      const score = relevance * decay;
      const { snippet, anchor } = extractWindowSnippet(row.raw_body, built.tokens, sourceType);
      hits.push({
        docId: row.doc_id,
        sourceType,
        sourcePlugin: row.source_plugin,
        sourceRef: row.source_ref,
        title: row.title,
        validFromMs: row.valid_from_ms,
        snippet,
        ...(anchor ? { anchor } : {}),
        score,
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.validFromMs - a.validFromMs;
    });

    return hits.slice(0, limit);
  }

  getStats(): HistoryIndexStats {
    const db = this.requireDb();
    const rows = db
      .query<{ readonly source_type: string; readonly cnt: number }, []>(
        "SELECT source_type, COUNT(*) AS cnt FROM history_docs GROUP BY source_type",
      )
      .all();
    let sessionDocuments = 0;
    let externalDocuments = 0;
    for (const row of rows) {
      if (row.source_type === "session") sessionDocuments = row.cnt;
      if (row.source_type === "external_harness") externalDocuments = row.cnt;
    }
    return {
      totalDocuments: sessionDocuments + externalDocuments,
      sessionDocuments,
      externalDocuments,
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

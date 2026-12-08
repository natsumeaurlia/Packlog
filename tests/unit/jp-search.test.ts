import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import {
  buildFtsQuery,
  matchesNormalizedQuery,
  normalizeJapanese,
  tokenizeJapaneseForFts,
  upsertSearchIndex,
} from '../../server/jp-search.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

describe('Japanese normalization and FTS5 tokenization', () => {
  it('normalizes NFKC width, ASCII case, half-width katakana, and katakana/hiragana equivalence', () => {
    assert.equal(normalizeJapanese('ＡＰＩ設計１２３'), 'api設計123');
    assert.equal(normalizeJapanese('ログイン画面'), normalizeJapanese('ろぐいん画面'));
    assert.equal(normalizeJapanese('ﾛｸﾞｲﾝ'), normalizeJapanese('ログイン'));
    assert.equal(normalizeJapanese('ﾊﾟｽﾜｰﾄﾞ'), normalizeJapanese('ぱすわーど'));
    assert.equal(normalizeJapanese('キャッシュ戦略'), 'きゃっしゅ戦略');
    assert.equal(normalizeJapanese('ヴぁいおりん'), 'ゔぁいおりん');
    assert.equal(normalizeJapanese('通知　権限'), '通知 権限');
  });

  it('produces overlapping bigrams for CJK/kana runs while preserving ASCII words and trailing single-char lookup', () => {
    assert.equal(tokenizeJapaneseForFts('通知'), '通知 知');
    assert.equal(tokenizeJapaneseForFts('権限設定'), '権限 限設 設定 定');
    assert.equal(tokenizeJapaneseForFts('API設計'), 'api 設計 計');
    // Trailing unigrams are placed at the end so adjacent CJK+ASCII phrase adjacency remains intact.
    assert.equal(tokenizeJapaneseForFts('設計API'), '設計 api 計');
    assert.equal(tokenizeJapaneseForFts('第1回会議'), '第 1 回会 会議 議');
    assert.equal(tokenizeJapaneseForFts(''), '');
    assert.equal(tokenizeJapaneseForFts('   --- ***   '), '');
  });

  it('builds safe FTS5 queries for 2-char Japanese, 1-char fallback, multi-term AND, and mixed scripts', () => {
    assert.equal(buildFtsQuery('通知'), '"通知"');
    assert.equal(buildFtsQuery('権限'), '"権限"');
    assert.equal(buildFtsQuery('検索'), '"検索"');
    assert.equal(buildFtsQuery('請求'), '"請求"');
    assert.equal(buildFtsQuery('設計'), '"設計"');
    assert.equal(buildFtsQuery('税'), '"税"*');
    assert.equal(buildFtsQuery('通知　権限'), '"通知" "権限"');
    assert.equal(buildFtsQuery('ログイン'), '"ろぐ ぐい いん"');
    assert.equal(buildFtsQuery('API設計'), '"api 設計"');
    assert.equal(buildFtsQuery('beta-2', { prefix: true, prefixPhrase: false }), '"beta 2"');
    assert.equal(buildFtsQuery('beta-2', { prefix: true, prefixPhrase: true }), '"beta 2"*');
    assert.equal(buildFtsQuery('第1回'), '"第"* "1" "回"*');
    assert.equal(buildFtsQuery('   '), null);
    assert.equal(buildFtsQuery('%'), null);
  });

  it('matches normalized multi-term project names across kana and width variations', () => {
    assert.equal(matchesNormalizedQuery('あるふぁ', 'ALPHA アルファ開発'), true);
    assert.equal(matchesNormalizedQuery('ＡＬＰＨＡ　開発', 'ALPHA アルファ開発'), true);
    assert.equal(matchesNormalizedQuery('ﾍﾞｰﾀ', 'ベータ版'), true);
    assert.equal(matchesNormalizedQuery('ガンマ', 'アルファ開発'), false);
  });

  it('never throws SQLite FTS5 syntax errors on adversarial or operator-laden input', () => {
    const { sqlite } = createMemoryDb();
    const stmt = sqlite.prepare('SELECT rowid FROM search_index_fts WHERE search_index_fts MATCH ?');
    const adversarialInputs = [
      '"',
      '""',
      '"""',
      '*',
      '***',
      'OR',
      'AND',
      'NOT',
      'NEAR',
      'NEAR/5',
      'a OR b',
      '-excluded',
      '+included',
      '^boosted',
      '(a OR b) AND NOT c',
      'title_tokens:secret',
      'body_tokens:"unclosed',
      "'; DROP TABLE issues; --",
      '%',
      '___',
      '\\',
      '\0\n\t',
      '通知"*"OR(NEAR)',
      'あ'.repeat(1000),
    ];

    for (const raw of adversarialInputs) {
      const q = buildFtsQuery(raw);
      if (q === null) continue;
      assert.doesNotThrow(
        () => {
          stmt.all(q);
        },
        `FTS5 threw for input: ${JSON.stringify(raw)} -> ${q}`
      );
    }
  });

  it('uses the FTS5 inverted index for 2-char and 1-char Japanese queries instead of scanning issues', async () => {
    const { DB, sqlite } = createMemoryDb();
    sqlite.prepare("INSERT INTO projects (id, project_key, name) VALUES (1, 'JP', '日本語プロジェクト')").run();

    const samples = [
      { id: 1, key: 'JP-1', title: '通知メールの送信遅延', body: '消費税の請求書PDFを確認する' },
      { id: 2, key: 'JP-2', title: '権限チェックの改善', body: 'API設計レビューとキャッシュ最適化' },
      { id: 3, key: 'JP-3', title: '検索機能の高速化', body: '設計APIと第1回会議の議事録' },
    ];
    for (const s of samples) {
      await upsertSearchIndex(DB, {
        entityType: 'issue',
        entityId: s.id,
        projectId: 1,
        entityKey: s.key,
        title: s.title,
        body: s.body,
        updatedAt: '2026-12-08 10:00:00',
      });
    }

    const searchKeys = (q: string): string[] => {
      const fts = buildFtsQuery(q);
      assert.ok(fts, `Expected FTS query for ${q}`);
      return (
        sqlite
          .prepare(
            `SELECT m.entity_key
               FROM search_index_fts
               JOIN search_index_meta m ON m.id = search_index_fts.rowid
              WHERE search_index_fts MATCH ?
              ORDER BY bm25(search_index_fts, 5.0, 1.0) ASC, m.entity_id ASC`
          )
          .all(fts) as { entity_key: string }[]
      ).map((r) => r.entity_key);
    };

    assert.deepEqual(searchKeys('通知'), ['JP-1']);
    assert.deepEqual(searchKeys('請求'), ['JP-1']);
    assert.deepEqual(searchKeys('権限'), ['JP-2']);
    assert.deepEqual(searchKeys('検索'), ['JP-3']);
    assert.deepEqual(searchKeys('設計').sort(), ['JP-2', 'JP-3']);
    // Trailing single kanji inside a longer compound word matches via FTS5 prefix index.
    assert.deepEqual(searchKeys('税'), ['JP-1']);
    assert.deepEqual(searchKeys('設計API'), ['JP-3']);
    assert.deepEqual(searchKeys('第1回'), ['JP-3']);
    assert.deepEqual(searchKeys('きゃっしゅ'), ['JP-2']);
    assert.deepEqual(searchKeys('ａｐｉ設計'), ['JP-2']);

    const notifyQuery = buildFtsQuery('通知');
    assert.ok(notifyQuery);
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT m.entity_id
           FROM search_index_fts
           JOIN search_index_meta m ON m.id = search_index_fts.rowid
          WHERE search_index_fts MATCH ?`
      )
      .all(notifyQuery) as { detail: string }[];
    assert.ok(
      plan.some((p) => /search_index_fts VIRTUAL TABLE INDEX/.test(p.detail)),
      `Expected FTS5 virtual table index plan, got: ${plan.map((p) => p.detail).join(' | ')}`
    );
  });

  it('tokenizes a realistic Japanese issue body in sub-millisecond time for Cloudflare Workers Free CPU budget', () => {
    const sampleBody = (
      'Cloudflare D1 の Free プラン環境で日本語の全文検索を高速に動作させるための設計メモです。' +
      '通知・権限・検索・請求・設計などの2文字熟語や、カタカナ（キャッシュ、サーバー、ログイン）とひらがな、' +
      '全角英数字（ＡＰＩ１２３）の表記揺れを吸収し、FTS5 の転置インデックスで最小限の行読み取りを実現します。\n'
    ).repeat(12);
    assert.ok(sampleBody.length > 1500);

    // Warm up JIT before measuring.
    for (let i = 0; i < 20; i++) tokenizeJapaneseForFts(sampleBody);

    const iterations = 100;
    const start = performance.now();
    let tokenStr = '';
    for (let i = 0; i < iterations; i++) {
      tokenStr = tokenizeJapaneseForFts(sampleBody);
    }
    const avgMs = (performance.now() - start) / iterations;
    assert.ok(tokenStr.length > 0);
    assert.ok(avgMs < 1.0, `Expected sub-millisecond tokenization (< 1.0ms), measured ${avgMs.toFixed(3)}ms`);
  });
});

import { Observable } from '@nativescript/core';
import { knownFolders, File } from '@nativescript/core';
import { openDatabase, SQLiteDatabase, SQLiteArrayResult, DatabaseOptions } from '@nativescript/sqlite';

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function dbPath(name: string): string {
  return `${knownFolders.documents().path}/${name}`;
}

function freshDb(name: string, options: Partial<Parameters<typeof openDatabase>[0]> = {}): SQLiteDatabase {
  const path = dbPath(name);
  if (File.exists(path)) File.fromPath(path).remove();
  return openDatabase({ path, ...options, encryptionKey: 'oii' });
}

// ─────────────────────────────────────────────────────────────────────────────
// DemoSharedSqlite
// ─────────────────────────────────────────────────────────────────────────────

export class DemoSharedSqlite extends Observable {
  // ── entry-point: run everything ──────────────────────────────────────────
  async testAll() {
    const suites = ['testBasicCRUD', 'testTypeRoundtrip', 'testSelectArray', 'testSyncAPI', 'testReadTransaction', 'testSavepoint', 'testRuntimeInfo', 'testLowLevelTransactions', 'testErrorHandling', 'testPreparedStatements', 'testConcurrency'] as const;

    let passed = 0;
    let failed = 0;
    for (const name of suites) {
      try {
        console.log(`\n▶ ${name} …`);
        await (this as any)[name]();
        console.log(`✓ ${name}`);
        passed++;
      } catch (e: any) {
        console.error(`✗ ${name}: ${e?.message ?? e}`);
        failed++;
      }
    }
    console.log(`\n══ Results: ${passed} passed, ${failed} failed ══`);
  }

  // ── 1. Basic CRUD ────────────────────────────────────────────────────────
  async testBasicCRUD() {
    const TAG = '[BasicCRUD]';
    const db = freshDb('test_crud.db');

    await db.execute(`CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, value REAL)`);

    await db.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['apple', 1.5]);
    await db.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['banana', 2.75]);
    await db.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['cherry', 3.0]);

    const apple = await db.get<{ id: number; name: string; value: number }>(`SELECT * FROM items WHERE name = ?`, ['apple']);
    assert(!!apple && apple.name === 'apple' && apple.value === 1.5, `apple read-back: ${JSON.stringify(apple)}`);
    console.log(TAG, 'Single-row SELECT ✓');

    const all = await db.select<{ name: string }>(`SELECT * FROM items ORDER BY id`);
    assert(all.length === 3, `expected 3 rows, got ${all.length}`);
    assert(all[0].name === 'apple' && all[1].name === 'banana' && all[2].name === 'cherry', 'row order wrong');
    console.log(TAG, 'Full-table SELECT ✓');

    await db.execute(`UPDATE items SET value = ? WHERE name = ?`, [99.9, 'banana']);
    const banana = await db.get<{ value: number }>(`SELECT value FROM items WHERE name = ?`, ['banana']);
    assert(banana?.value === 99.9, `banana update: ${JSON.stringify(banana)}`);
    console.log(TAG, 'UPDATE ✓');

    await db.execute(`DELETE FROM items WHERE name = ?`, ['cherry']);
    const count = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM items`);
    assert(count?.n === 2, `delete count: ${count?.n}`);
    console.log(TAG, 'DELETE ✓');

    // TRANSACTION commit
    await db.transaction(async (tx) => {
      await tx.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['date', 4.0]);
      await tx.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['elderberry', 5.0]);
    });
    const afterCommit = await db.select(`SELECT name FROM items ORDER BY id`);
    assert(afterCommit.length === 4, `commit count: ${afterCommit.length}`);
    console.log(TAG, 'TRANSACTION commit ✓');

    // TRANSACTION rollback
    try {
      await db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO items (name, value) VALUES (?, ?)`, ['fig', 6.0]);
        throw new Error('intentional rollback');
      });
    } catch (e: any) {
      assert(e.message.includes('intentional rollback'), 'wrong error propagated');
    }
    const afterRollback = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM items`);
    assert(afterRollback?.n === 4, `rollback count: ${afterRollback?.n}`);
    console.log(TAG, 'TRANSACTION rollback ✓');

    // PREPARED STATEMENT via db.prepare
    const stmt = await db.prepare(`SELECT name, value FROM items WHERE name = ?`);
    const d = await stmt.get<{ name: string; value: number }>(['date']);
    assert(d?.name === 'date' && d?.value === 4.0, `prepared get: ${JSON.stringify(d)}`);
    await stmt.finalize();
    console.log(TAG, 'PREPARED STATEMENT ✓');

    await db.close();
    console.log(TAG, '✓ All basic CRUD tests passed');
  }

  // ── 2. Type round-trips ──────────────────────────────────────────────────
  async testTypeRoundtrip() {
    const TAG = '[TypeRoundtrip]';
    const db = freshDb('test_types.db');

    await db.execute(`CREATE TABLE t (
      id    INTEGER PRIMARY KEY,
      s     TEXT,
      n     INTEGER,
      f     REAL,
      b     BOOLEAN,
      blob  BLOB,
      nil   TEXT
    )`);

    const buf = new ArrayBuffer(8);
    new Uint8Array(buf).set([1, 2, 3, 4, 5, 6, 7, 8]);

    await db.execute(`INSERT INTO t (id, s, n, f, b, blob, nil) VALUES (?, ?, ?, ?, ?, ?, ?)`, [1, 'hello', 42, 3.14159, true, buf, null]);

    const row = await db.get<any>(`SELECT * FROM t WHERE id = 1`);
    assert(row.s === 'hello', `string: ${row.s}`);
    assert(row.n === 42, `integer: ${row.n}`);
    assert(Math.abs(row.f - 3.14159) < 1e-5, `float: ${row.f}`);
    // SQLite stores BOOLEAN as integer; plugin may return 1 or true
    assert(row.b === true || row.b === 1, `boolean: ${row.b}`);
    assert(row.blob instanceof ArrayBuffer && row.blob.byteLength === 8, `blob byteLength: ${row.blob?.byteLength}`);
    const bytes = new Uint8Array(row.blob);
    assert(bytes[0] === 1 && bytes[7] === 8, `blob bytes: ${Array.from(bytes)}`);
    assert(row.nil === null, `null: ${row.nil}`);
    console.log(TAG, 'All types round-tripped ✓');

    // Empty string and zero
    await db.execute(`INSERT INTO t (id, s, n, f, b, blob, nil) VALUES (?, ?, ?, ?, ?, ?, ?)`, [2, '', 0, 0.0, false, new ArrayBuffer(0), null]);
    const row2 = await db.get<any>(`SELECT * FROM t WHERE id = 2`);
    assert(row2.s === '', `empty string: "${row2.s}"`);
    assert(row2.n === 0, `zero int: ${row2.n}`);
    assert(row2.f === 0.0, `zero float: ${row2.f}`);
    assert(row2.b === false || row2.b === 0, `false boolean: ${row2.b}`);
    assert(row2.blob instanceof ArrayBuffer && row2.blob.byteLength === 0, `empty blob`);
    console.log(TAG, 'Edge-case values ✓');

    await db.close();
    console.log(TAG, '✓ All type round-trip tests passed');
  }

  // ── 3. selectArray / getArray ────────────────────────────────────────────
  async testSelectArray() {
    const TAG = '[SelectArray]';
    const db = freshDb('test_array.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, val REAL)`);
    await db.execute(`INSERT INTO t VALUES (1, 'a', 1.1)`);
    await db.execute(`INSERT INTO t VALUES (2, 'b', 2.2)`);
    await db.execute(`INSERT INTO t VALUES (3, 'c', 3.3)`);

    const result = await db.selectArray(`SELECT id, name, val FROM t ORDER BY id`);
    assert(result.columns.length === 3, `columns.length: ${result.columns.length}`);
    assert(result.columns[0] === 'id', `col[0]: ${result.columns[0]}`);
    assert(result.columns[1] === 'name', `col[1]: ${result.columns[1]}`);
    assert(result.columns[2] === 'val', `col[2]: ${result.columns[2]}`);
    assert(result.rows.length === 3, `rows.length: ${result.rows.length}`);
    assert(result.rows[0][0] === 1, `rows[0][0]: ${result.rows[0][0]}`);
    assert(result.rows[1][1] === 'b', `rows[1][1]: ${result.rows[1][1]}`);
    assert(Math.abs((result.rows[2][2] as number) - 3.3) < 1e-9, `rows[2][2]: ${result.rows[2][2]}`);
    console.log(TAG, 'selectArray ✓');

    const one = await db.getArray(`SELECT id, name FROM t WHERE id = ?`, [2]);
    assert(one.columns.length === 2, `getArray columns: ${one.columns.length}`);
    assert(one.rows.length === 1, `getArray rows: ${one.rows.length}`);
    assert(one.rows[0][1] === 'b', `getArray value: ${one.rows[0][1]}`);
    console.log(TAG, 'getArray ✓');

    const none = await db.getArray(`SELECT * FROM t WHERE id = 999`);
    assert(none.rows.length === 0, `getArray empty: ${none.rows.length}`);
    console.log(TAG, 'getArray (no rows) ✓');

    // selectArray via prepared statement
    const stmt = await db.prepare(`SELECT id, name, val FROM t WHERE id > ?`);
    const stmtResult = await stmt.selectArray([1]);
    assert(stmtResult.rows.length === 2, `stmt.selectArray rows: ${stmtResult.rows.length}`);
    const oneArr = await stmt.getArray([2]);
    assert(oneArr.rows.length === 1 && oneArr.rows[0][0] === 3, `stmt.getArray: ${JSON.stringify(oneArr.rows[0])}`);
    await stmt.finalize();
    console.log(TAG, 'PreparedStatement selectArray/getArray ✓');

    await db.close();
    console.log(TAG, '✓ All selectArray tests passed');
  }

  // ── 4. Sync API ──────────────────────────────────────────────────────────
  async testSyncAPI() {
    const TAG = '[SyncAPI]';
    const db = freshDb('test_sync.db');

    db.executeSync(`CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)`);
    db.executeSync(`INSERT INTO t VALUES (1, 'alpha')`);
    db.executeSync(`INSERT INTO t VALUES (2, 'beta')`);
    db.executeSync(`INSERT INTO t VALUES (3, 'gamma')`);

    const rows = db.selectSync<{ id: number; val: string }>(`SELECT * FROM t ORDER BY id`);
    assert(rows.length === 3, `selectSync rows: ${rows.length}`);
    assert(rows[0].val === 'alpha', `selectSync[0].val: ${rows[0].val}`);
    assert(rows[2].val === 'gamma', `selectSync[2].val: ${rows[2].val}`);
    console.log(TAG, 'selectSync ✓');

    const one = db.getSync<{ val: string }>(`SELECT val FROM t WHERE id = ?`, [2]);
    assert(one?.val === 'beta', `getSync: ${one?.val}`);
    console.log(TAG, 'getSync ✓');

    const missing = db.getSync(`SELECT * FROM t WHERE id = 999`);
    assert(missing === undefined || missing === null, `getSync missing: ${missing}`);
    console.log(TAG, 'getSync (no row) ✓');

    const arr = db.selectArraySync(`SELECT id, val FROM t ORDER BY id`);
    assert(arr.columns[0] === 'id' && arr.columns[1] === 'val', `selectArraySync columns: ${arr.columns}`);
    assert(arr.rows.length === 3, `selectArraySync rows: ${arr.rows.length}`);
    assert(arr.rows[1][1] === 'beta', `selectArraySync[1][1]: ${arr.rows[1][1]}`);
    console.log(TAG, 'selectArraySync ✓');

    const oneArr = db.getArraySync(`SELECT id, val FROM t WHERE id = ?`, [1]);
    assert(oneArr.rows.length === 1 && oneArr.rows[0][1] === 'alpha', `getArraySync: ${JSON.stringify(oneArr)}`);
    console.log(TAG, 'getArraySync ✓');

    await db.close();
    console.log(TAG, '✓ All sync API tests passed');
  }

  // ── 5. readTransaction ───────────────────────────────────────────────────
  async testReadTransaction() {
    const TAG = '[ReadTransaction]';
    const db = freshDb('test_readtx.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);
    await db.execute(`INSERT INTO t VALUES (1, 'one')`);
    await db.execute(`INSERT INTO t VALUES (2, 'two')`);

    // reads inside readTransaction work
    await db.readTransaction(async (tx) => {
      const rows = await tx.select<{ v: string }>(`SELECT v FROM t ORDER BY id`);
      assert(rows.length === 2, `readTx rows: ${rows.length}`);
      assert(rows[0].v === 'one', `readTx[0]: ${rows[0].v}`);
      console.log(TAG, 'select inside readTransaction ✓');

      const one = await tx.get<{ v: string }>(`SELECT v FROM t WHERE id = ?`, [2]);
      assert(one?.v === 'two', `readTx get: ${one?.v}`);
      console.log(TAG, 'get inside readTransaction ✓');

      const arr = await tx.selectArray(`SELECT id, v FROM t ORDER BY id`);
      assert(arr.rows.length === 2 && arr.rows[0][1] === 'one', `readTx selectArray: ${JSON.stringify(arr.rows[0])}`);
      console.log(TAG, 'selectArray inside readTransaction ✓');
    });

    await db.close();
    console.log(TAG, '✓ All readTransaction tests passed');
  }

  // ── 6. Savepoints (nested transactions) ─────────────────────────────────
  async testSavepoint() {
    const TAG = '[Savepoint]';
    const db = freshDb('test_savepoint.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);

    // nested savepoint commit
    await db.transaction(async (tx) => {
      await tx.execute(`INSERT INTO t VALUES (1, 'outer')`);
      await tx.savepoint(async (sp) => {
        await sp.execute(`INSERT INTO t VALUES (2, 'inner')`);
        // both rows visible inside the savepoint
        const rows = await sp.select(`SELECT id FROM t ORDER BY id`);
        assert(rows.length === 2, `savepoint rows visible: ${rows.length}`);
      });
    });
    const after = await db.select(`SELECT id FROM t ORDER BY id`);
    assert(after.length === 2, `after savepoint commit: ${after.length}`);
    console.log(TAG, 'Savepoint commit ✓');

    // nested savepoint rollback
    await db.transaction(async (tx) => {
      await tx.execute(`INSERT INTO t VALUES (3, 'outer2')`);
      try {
        await tx.savepoint(async (sp) => {
          await sp.execute(`INSERT INTO t VALUES (4, 'should-rollback')`);
          throw new Error('rollback savepoint');
        });
      } catch (e: any) {
        assert(e.message.includes('rollback savepoint'), 'wrong savepoint error');
      }
      // row 4 must not be there, row 3 should still be pending
      const rows = await tx.select(`SELECT id FROM t ORDER BY id`);
      assert(!rows.some((r: any) => r.id === 4), 'row 4 was not rolled back');
      assert(
        rows.some((r: any) => r.id === 3),
        'row 3 missing after sp rollback',
      );
    });

    const final = await db.select(`SELECT id FROM t ORDER BY id`);
    assert(final.length === 3, `final row count: ${final.length}`);
    assert(
      final.some((r: any) => r.id === 3),
      'row 3 missing after outer commit',
    );
    console.log(TAG, 'Savepoint rollback ✓');

    await db.close();
    console.log(TAG, '✓ All savepoint tests passed');
  }

  // ── 7. getRuntimeInfo ────────────────────────────────────────────────────
  async testRuntimeInfo() {
    const TAG = '[RuntimeInfo]';
    const db = freshDb('test_rtinfo.db');

    const info = db.getRuntimeInfo();
    console.log(TAG, JSON.stringify(info));
    assert(typeof info.version === 'string' && info.version.length > 0, `version: ${info.version}`);
    assert(typeof info.sourceId === 'string' && info.sourceId.length > 0, `sourceId: ${info.sourceId}`);
    assert(Array.isArray(info.compileOptions), `compileOptions not array`);
    // Bundled build should include at least some known options
    const opts = info.compileOptions.join(',');
    console.log(TAG, `SQLite ${info.version}, options: ${opts}`);
    console.log(TAG, 'getRuntimeInfo ✓');

    await db.close();
    console.log(TAG, '✓ RuntimeInfo tests passed');
  }

  // ── 8. Low-level transaction control ────────────────────────────────────
  async testLowLevelTransactions() {
    const TAG = '[LowLevel]';
    const db = freshDb('test_lowlevel.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);

    // commit path
    const txId = await db.beginTransaction('immediate');
    await db.executeInTransaction(txId, `INSERT INTO t VALUES (?, ?)`, [1, 'committed']);
    await db.executeInTransaction(txId, `INSERT INTO t VALUES (?, ?)`, [2, 'also-committed']);
    const midRows = await db.selectInTransaction(txId, `SELECT id FROM t ORDER BY id`);
    assert(midRows.length === 2, `mid-tx rows: ${midRows.length}`);
    await db.commitTransaction(txId);

    const rows = await db.select(`SELECT id FROM t ORDER BY id`);
    assert(rows.length === 2, `after commit: ${rows.length}`);
    console.log(TAG, 'beginTransaction + commit ✓');

    // rollback path
    const txId2 = await db.beginTransaction();
    await db.executeInTransaction(txId2, `INSERT INTO t VALUES (?, ?)`, [3, 'rolled-back']);
    await db.rollbackTransaction(txId2);

    const after = await db.select(`SELECT id FROM t`);
    assert(after.length === 2, `after rollback: ${after.length}`);
    console.log(TAG, 'beginTransaction + rollback ✓');

    // selectArrayInTransaction
    const txId3 = await db.beginTransaction('deferred');
    const arrResult = await db.selectArrayInTransaction(txId3, `SELECT id, v FROM t ORDER BY id`);
    assert(arrResult.columns.length === 2, `selectArrayInTransaction columns: ${arrResult.columns.length}`);
    assert(arrResult.rows.length === 2, `selectArrayInTransaction rows: ${arrResult.rows.length}`);
    await db.commitTransaction(txId3);
    console.log(TAG, 'selectArrayInTransaction ✓');

    await db.close();
    console.log(TAG, '✓ All low-level transaction tests passed');
  }

  // ── 9. Error handling ────────────────────────────────────────────────────
  async testErrorHandling() {
    const TAG = '[ErrorHandling]';
    const db = freshDb('test_errors.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)`);
    await db.execute(`INSERT INTO t VALUES (1, 'hello')`);

    // Syntax error
    let syntaxThrew = false;
    try {
      await db.execute(`THIS IS NOT SQL`);
    } catch {
      syntaxThrew = true;
    }
    assert(syntaxThrew, 'syntax error should throw');
    console.log(TAG, 'Syntax error throws ✓');

    // UNIQUE / PRIMARY KEY constraint violation
    let constraintThrew = false;
    try {
      await db.execute(`INSERT INTO t VALUES (1, 'duplicate')`);
    } catch {
      constraintThrew = true;
    }
    assert(constraintThrew, 'constraint violation should throw');
    console.log(TAG, 'Constraint violation throws ✓');

    // NOT NULL constraint
    let notNullThrew = false;
    try {
      await db.execute(`INSERT INTO t (id, v) VALUES (2, NULL)`);
    } catch {
      notNullThrew = true;
    }
    assert(notNullThrew, 'NOT NULL violation should throw');
    console.log(TAG, 'NOT NULL violation throws ✓');

    // Transaction error leaves DB intact
    try {
      await db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO t VALUES (3, 'ok')`);
        await tx.execute(`INSERT INTO t VALUES (1, 'conflict')`); // constraint
      });
    } catch {
      /* expected */
    }
    const count = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM t`);
    assert(count?.n === 1, `rows after failed tx: ${count?.n}`);
    console.log(TAG, 'Failed transaction rolls back ✓');

    // select on non-existent table
    let tableThrew = false;
    try {
      await db.select(`SELECT * FROM nonexistent_table`);
    } catch {
      tableThrew = true;
    }
    assert(tableThrew, 'missing table should throw');
    console.log(TAG, 'Missing table throws ✓');

    await db.close();
    console.log(TAG, '✓ All error-handling tests passed');
  }

  // ── 10. Prepared statements – all methods ────────────────────────────────
  async testPreparedStatements() {
    const TAG = '[PreparedStatements]';
    const db = freshDb('test_prepared.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, val REAL)`);
    await db.execute(`INSERT INTO t VALUES (1, 'alpha', 1.1)`);
    await db.execute(`INSERT INTO t VALUES (2, 'beta',  2.2)`);
    await db.execute(`INSERT INTO t VALUES (3, 'gamma', 3.3)`);

    // execute (write)
    const ins = await db.prepare(`INSERT INTO t VALUES (?, ?, ?)`);
    await ins.execute([4, 'delta', 4.4]);
    await ins.execute([5, 'epsilon', 5.5]);
    await ins.finalize();
    const total = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM t`);
    assert(total?.n === 5, `after prepared inserts: ${total?.n}`);
    console.log(TAG, 'PreparedStatement.execute ✓');

    // select
    const selStmt = await db.prepare(`SELECT name, val FROM t WHERE id > ? ORDER BY id`);
    const rows = await selStmt.select<{ name: string; val: number }>([2]);
    assert(rows.length === 3, `stmt.select rows: ${rows.length}`);
    assert(rows[0].name === 'gamma', `stmt.select[0].name: ${rows[0].name}`);
    console.log(TAG, 'PreparedStatement.select ✓');

    // get
    const row = await selStmt.get<{ name: string }>([3]);
    assert(row?.name === 'delta', `stmt.get: ${row?.name}`);
    console.log(TAG, 'PreparedStatement.get ✓');

    // selectArray
    const arrResult: SQLiteArrayResult = await selStmt.selectArray([1]);
    assert(arrResult.columns[0] === 'name', `stmt.selectArray col[0]: ${arrResult.columns[0]}`);
    assert(arrResult.rows.length === 4, `stmt.selectArray rows: ${arrResult.rows.length}`);
    console.log(TAG, 'PreparedStatement.selectArray ✓');

    // getArray
    const oneArr = await selStmt.getArray([4]);
    assert(oneArr.rows.length === 1 && oneArr.rows[0][0] === 'epsilon', `stmt.getArray: ${JSON.stringify(oneArr.rows[0])}`);
    console.log(TAG, 'PreparedStatement.getArray ✓');

    await selStmt.finalize();

    // finalize is idempotent (no throw on second call)
    let finalizeOk = true;
    try {
      await selStmt.finalize();
    } catch {
      finalizeOk = false;
    }
    assert(finalizeOk, 'double finalize should not throw');
    console.log(TAG, 'PreparedStatement.finalize idempotent ✓');

    await db.close();
    console.log(TAG, '✓ All prepared-statement tests passed');
  }

  // ── 11. Concurrency ──────────────────────────────────────────────────────
  async testConcurrency() {
    const TAG = '[Concurrency]';
    const ROWS = 5000;
    const CONCURRENT_READS = 50;

    const dbPath = knownFolders.documents().path + '/test_concurrency.db';
    if (File.exists(dbPath)) File.fromPath(dbPath).remove();

    console.log(TAG, `Opening DB, inserting ${ROWS} rows…`);
    const db = openDatabase({ path: dbPath, poolSize: 4 });

    await db.execute(`CREATE TABLE data (id INTEGER PRIMARY KEY, value INTEGER, label TEXT)`);

    // ── Bulk insert in a single transaction ───────────────────────────────
    const insertStart = Date.now();
    await db.transaction(async (tx) => {
      for (let i = 0; i < ROWS; i++) {
        await tx.execute(`INSERT INTO data (value, label) VALUES (?, ?)`, [i, `item-${i}`]);
      }
    });
    const insertMs = Date.now() - insertStart;
    console.log(TAG, `Inserted ${ROWS} rows in ${insertMs}ms (${(insertMs / ROWS).toFixed(3)}ms/row)`);

    // ── Fire many reads concurrently and verify non-blocking ─────────────
    // If reads were serialised, total time ≈ CONCURRENT_READS × per-query time.
    // With a reader pool, they should all complete in roughly one batch.
    console.log(TAG, `Launching ${CONCURRENT_READS} concurrent SELECT queries…`);
    const readStart = Date.now();
    const readPromises = Array.from({ length: CONCURRENT_READS }, (_, i) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data WHERE value >= ?`, [i * (ROWS / CONCURRENT_READS)]));
    const readResults = await Promise.all(readPromises);
    const readMs = Date.now() - readStart;

    // Verify every result is plausible (each count should be > 0 and ≤ ROWS)
    const allValid = readResults.every((r) => r != null && r.n > 0 && r.n <= ROWS);
    console.log(TAG, `All ${CONCURRENT_READS} reads completed in ${readMs}ms (${(readMs / CONCURRENT_READS).toFixed(3)}ms/read) — results valid: ${allValid}`);
    if (!allValid) {
      console.error(TAG, 'Unexpected counts:', JSON.stringify(readResults));
      throw new Error('Concurrency read results invalid');
    }

    // ── Interleave writes and reads ───────────────────────────────────────
    // Start a bulk-insert transaction and fire reads simultaneously.
    // Reads should proceed on reader connections while the writer is busy.
    console.log(TAG, 'Interleaving writes and concurrent reads…');
    const interleaveStart = Date.now();

    const EXTRA = 500;
    const writePromise = db.transaction(async (tx) => {
      for (let i = ROWS; i < ROWS + EXTRA; i++) {
        await tx.execute(`INSERT INTO data (value, label) VALUES (?, ?)`, [i, `extra-${i}`]);
      }
    });

    // These reads run on reader connections while the transaction is open —
    // they see the pre-transaction snapshot (ROWS rows, not ROWS+EXTRA).
    const midReadPromises = Array.from({ length: 30 }, () => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data`));

    await Promise.all([writePromise, ...midReadPromises]);
    const interleaveMs = Date.now() - interleaveStart;
    console.log(TAG, `Interleaved write + 30 reads completed in ${interleaveMs}ms (${(interleaveMs / 30).toFixed(3)}ms/read)`);

    // After commit, count must reflect all rows
    const total = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data`);
    console.log(TAG, `Total rows after interleaved ops: ${total?.n} (expected ${ROWS + EXTRA})`);
    if (total?.n !== ROWS + EXTRA) throw new Error(`Expected ${ROWS + EXTRA} rows, got ${total?.n}`);

    // ── Prepared statement concurrency ────────────────────────────────────
    console.log(TAG, 'Concurrent prepared statement selects…');
    const PREP_COUNT = 200;
    const stmt = await db.prepare(`SELECT label FROM data WHERE value = ?`);
    const prepStart = Date.now();
    const prepPromises = Array.from({ length: PREP_COUNT }, (_, i) => stmt.get<{ label: string }>([i]));
    const prepResults = await Promise.all(prepPromises);
    const prepMs = Date.now() - prepStart;
    const prepValid = prepResults.every((r, i) => r?.label === `item-${i}`);
    console.log(TAG, `${PREP_COUNT} concurrent prepared reads in ${prepMs}ms (${(prepMs / PREP_COUNT).toFixed(3)}ms/read) — labels correct: ${prepValid}`);
    if (!prepValid) throw new Error('Prepared statement concurrency results invalid');
    await stmt.finalize();

    // ── Large result-set marshalling ──────────────────────────────────────
    // Fetch every row (all columns) in a single query to stress the native→JS
    // marshalling path rather than SQLite query execution itself.
    const TOTAL_ROWS = ROWS + EXTRA;
    console.log(TAG, `Large read: fetching all ${TOTAL_ROWS} rows (SELECT *)…`);
    const largeReadStart = Date.now();
    const allRows = await db.select<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
    const largeReadMs = Date.now() - largeReadStart;
    if (allRows.length !== TOTAL_ROWS) throw new Error(`Large read: expected ${TOTAL_ROWS} rows, got ${allRows.length}`);
    console.log(TAG, `Large read: ${allRows.length} rows in ${largeReadMs}ms (${(largeReadMs / allRows.length).toFixed(4)}ms/row)`);

    // Run several concurrent large reads to stress concurrent marshalling.
    const LARGE_CONCURRENT = 5;
    console.log(TAG, `Large concurrent read: ${LARGE_CONCURRENT}× SELECT * simultaneously…`);
    const largeConcurrentStart = Date.now();
    const largeConcurrentResults = await Promise.all(Array.from({ length: LARGE_CONCURRENT }, () => db.select<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`)));
    const largeConcurrentMs = Date.now() - largeConcurrentStart;
    const largeConcurrentValid = largeConcurrentResults.every((r) => r.length === TOTAL_ROWS);
    console.log(TAG, `Large concurrent read: ${LARGE_CONCURRENT}× ${TOTAL_ROWS} rows in ${largeConcurrentMs}ms (${(largeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row across all) — valid: ${largeConcurrentValid}`);
    if (!largeConcurrentValid) throw new Error('Large concurrent read: row count mismatch');

    // ── Sync API comparison ───────────────────────────────────────────────
    // Run the equivalent operations using synchronous methods on the JS thread.
    // This shows the baseline cost with zero async overhead.
    console.log(TAG, 'Sync API comparison…');

    // Reset table to clean state for fair comparison
    db.executeSync(`DELETE FROM data`);

    // Sync INSERT 5000 rows with explicit transaction
    const syncInsertStart = Date.now();
    db.executeSync('BEGIN');
    for (let i = 0; i < ROWS; i++) {
      db.executeSync(`INSERT INTO data (value, label) VALUES (?, ?)`, [i, `item-${i}`]);
    }
    db.executeSync('COMMIT');
    const syncInsertMs = Date.now() - syncInsertStart;
    console.log(TAG, `Sync insert: ${ROWS} rows in ${syncInsertMs}ms (${(syncInsertMs / ROWS).toFixed(3)}ms/row)`);
    const syncTotalRows = ROWS;

    // 50 sequential sync reads
    const syncReadStart = Date.now();
    const syncReadResults: Array<{ n: number } | undefined> = [];
    for (let i = 0; i < CONCURRENT_READS; i++) {
      syncReadResults.push(db.getSync<{ n: number }>(`SELECT COUNT(*) AS n FROM data WHERE value >= ?`, [i * (ROWS / CONCURRENT_READS)]));
    }
    const syncReadMs = Date.now() - syncReadStart;
    const syncReadValid = syncReadResults.every((r) => r != null && r.n > 0 && r.n <= syncTotalRows);
    console.log(TAG, `${CONCURRENT_READS} sequential sync reads in ${syncReadMs}ms (${(syncReadMs / CONCURRENT_READS).toFixed(3)}ms/read) — valid: ${syncReadValid}`);

    // Sync large read
    const syncLargeStart = Date.now();
    const syncLargeRows = db.selectSync<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
    const syncLargeMs = Date.now() - syncLargeStart;
    if (syncLargeRows.length !== syncTotalRows) throw new Error(`Sync large read: expected ${syncTotalRows} rows, got ${syncLargeRows.length}`);
    console.log(TAG, `Sync large read: ${syncLargeRows.length} rows in ${syncLargeMs}ms (${(syncLargeMs / syncLargeRows.length).toFixed(4)}ms/row)`);

    // 5 sequential sync large reads
    const syncLargeConcurrentStart = Date.now();
    for (let i = 0; i < LARGE_CONCURRENT; i++) {
      const r = db.selectSync<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
      if (r.length !== syncTotalRows) throw new Error(`Sync large read ${i}: expected ${syncTotalRows} rows, got ${r.length}`);
    }
    const syncLargeConcurrentMs = Date.now() - syncLargeConcurrentStart;
    console.log(TAG, `${LARGE_CONCURRENT}× sync large reads in ${syncLargeConcurrentMs}ms (${(syncLargeConcurrentMs / (LARGE_CONCURRENT * syncTotalRows)).toFixed(4)}ms/row)`);

    await db.close();
    console.log(
      TAG,
      `All concurrency tests passed! (insert ${insertMs}ms/${(insertMs / ROWS).toFixed(3)}ms/row, reads ${readMs}ms/${(readMs / CONCURRENT_READS).toFixed(3)}ms/read, interleave ${interleaveMs}ms/${(interleaveMs / 30).toFixed(3)}ms/read, prep ${prepMs}ms/${(prepMs / PREP_COUNT).toFixed(3)}ms/read, largeRead ${largeReadMs}ms/${(largeReadMs / TOTAL_ROWS).toFixed(4)}ms/row, largeConcurrent ${largeConcurrentMs}ms/${(largeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row, syncInsert ${syncInsertMs}ms/${(syncInsertMs / ROWS).toFixed(3)}ms/row, syncReads ${syncReadMs}ms/${(syncReadMs / CONCURRENT_READS).toFixed(3)}ms/read, syncLargeRead ${syncLargeMs}ms/${(syncLargeMs / syncTotalRows).toFixed(4)}ms/row, syncLargeConcurrent ${syncLargeConcurrentMs}ms/${(syncLargeConcurrentMs / (LARGE_CONCURRENT * syncTotalRows)).toFixed(4)}ms/row)`,
    );
  }

  async testConcurrencySync() {
    const TAG = '[Concurrency]';
    const ROWS = 5000;
    const CONCURRENT_READS = 50;

    const dbPath = knownFolders.documents().path + '/test_concurrency.db';
    if (File.exists(dbPath)) File.fromPath(dbPath).remove();

    console.log(TAG, `Opening DB, inserting ${ROWS} rows…`);
    const db = openDatabase({ path: dbPath, poolSize: 4 });

    await db.execute(`CREATE TABLE data (id INTEGER PRIMARY KEY, value INTEGER, label TEXT)`);

    // ── Bulk insert in a single transaction ───────────────────────────────
    const insertStart = Date.now();
    await db.transaction(async (tx) => {
      for (let i = 0; i < ROWS; i++) {
        await tx.execute(`INSERT INTO data (value, label) VALUES (?, ?)`, [i, `item-${i}`]);
      }
    });
    const insertMs = Date.now() - insertStart;
    console.log(TAG, `Inserted ${ROWS} rows in ${insertMs}ms (${(insertMs / ROWS).toFixed(3)}ms/row)`);

    // ── Fire many reads concurrently and verify non-blocking ─────────────
    // If reads were serialised, total time ≈ CONCURRENT_READS × per-query time.
    // With a reader pool, they should all complete in roughly one batch.
    console.log(TAG, `Launching ${CONCURRENT_READS} concurrent SELECT queries…`);
    const readStart = Date.now();
    const readPromises = Array.from({ length: CONCURRENT_READS }, (_, i) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data WHERE value >= ?`, [i * (ROWS / CONCURRENT_READS)]));
    const readResults = await Promise.all(readPromises);
    const readMs = Date.now() - readStart;

    // Verify every result is plausible (each count should be > 0 and ≤ ROWS)
    const allValid = readResults.every((r) => r != null && r.n > 0 && r.n <= ROWS);
    console.log(TAG, `All ${CONCURRENT_READS} reads completed in ${readMs}ms (${(readMs / CONCURRENT_READS).toFixed(3)}ms/read) — results valid: ${allValid}`);
    if (!allValid) {
      console.error(TAG, 'Unexpected counts:', JSON.stringify(readResults));
      throw new Error('Concurrency read results invalid');
    }

    // ── Interleave writes and reads ───────────────────────────────────────
    // Start a bulk-insert transaction and fire reads simultaneously.
    // Reads should proceed on reader connections while the writer is busy.
    console.log(TAG, 'Interleaving writes and concurrent reads…');
    const interleaveStart = Date.now();

    const EXTRA = 500;
    const writePromise = db.transaction(async (tx) => {
      for (let i = ROWS; i < ROWS + EXTRA; i++) {
        await tx.execute(`INSERT INTO data (value, label) VALUES (?, ?)`, [i, `extra-${i}`]);
      }
    });

    // These reads run on reader connections while the transaction is open —
    // they see the pre-transaction snapshot (ROWS rows, not ROWS+EXTRA).
    const midReadPromises = Array.from({ length: 30 }, () => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data`));

    await Promise.all([writePromise, ...midReadPromises]);
    const interleaveMs = Date.now() - interleaveStart;
    console.log(TAG, `Interleaved write + 30 reads completed in ${interleaveMs}ms (${(interleaveMs / 30).toFixed(3)}ms/read)`);

    // After commit, count must reflect all rows
    const total = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM data`);
    console.log(TAG, `Total rows after interleaved ops: ${total?.n} (expected ${ROWS + EXTRA})`);
    if (total?.n !== ROWS + EXTRA) throw new Error(`Expected ${ROWS + EXTRA} rows, got ${total?.n}`);

    // ── Prepared statement concurrency ────────────────────────────────────
    console.log(TAG, 'Concurrent prepared statement selects…');
    const PREP_COUNT = 200;
    const stmt = await db.prepare(`SELECT label FROM data WHERE value = ?`);
    const prepStart = Date.now();
    const prepPromises = Array.from({ length: PREP_COUNT }, (_, i) => stmt.get<{ label: string }>([i]));
    const prepResults = await Promise.all(prepPromises);
    const prepMs = Date.now() - prepStart;
    const prepValid = prepResults.every((r, i) => r?.label === `item-${i}`);
    console.log(TAG, `${PREP_COUNT} concurrent prepared reads in ${prepMs}ms (${(prepMs / PREP_COUNT).toFixed(3)}ms/read) — labels correct: ${prepValid}`);
    if (!prepValid) throw new Error('Prepared statement concurrency results invalid');
    await stmt.finalize();

    // ── Large result-set marshalling ──────────────────────────────────────
    // Fetch every row (all columns) in a single query to stress the native→JS
    // marshalling path rather than SQLite query execution itself.
    const TOTAL_ROWS = ROWS + EXTRA;
    console.log(TAG, `Large read: fetching all ${TOTAL_ROWS} rows (SELECT *)…`);
    const largeReadStart = Date.now();
    const allRows = await db.select<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
    const largeReadMs = Date.now() - largeReadStart;
    if (allRows.length !== TOTAL_ROWS) throw new Error(`Large read: expected ${TOTAL_ROWS} rows, got ${allRows.length}`);
    console.log(TAG, `Large read: ${allRows.length} rows in ${largeReadMs}ms (${(largeReadMs / allRows.length).toFixed(4)}ms/row)`);

    // Run several concurrent large reads to stress concurrent marshalling.
    const LARGE_CONCURRENT = 5;
    console.log(TAG, `Large concurrent read: ${LARGE_CONCURRENT}× SELECT * simultaneously…`);
    const largeConcurrentStart = Date.now();
    const largeConcurrentResults = await Promise.all(Array.from({ length: LARGE_CONCURRENT }, () => db.select<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`)));
    const largeConcurrentMs = Date.now() - largeConcurrentStart;
    const largeConcurrentValid = largeConcurrentResults.every((r) => r.length === TOTAL_ROWS);
    console.log(TAG, `Large concurrent read: ${LARGE_CONCURRENT}× ${TOTAL_ROWS} rows in ${largeConcurrentMs}ms (${(largeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row across all) — valid: ${largeConcurrentValid}`);
    if (!largeConcurrentValid) throw new Error('Large concurrent read: row count mismatch');

    // ── Sync API comparison ───────────────────────────────────────────────
    // Run the equivalent reads using synchronous methods on the JS thread.
    // This shows the baseline cost with zero async overhead.
    console.log(TAG, 'Sync API comparison…');

    // 50 sequential sync reads (equivalent to the concurrent async reads above)
    const syncReadStart = Date.now();
    const syncReadResults: Array<{ n: number } | undefined> = [];
    for (let i = 0; i < CONCURRENT_READS; i++) {
      syncReadResults.push(db.getSync<{ n: number }>(`SELECT COUNT(*) AS n FROM data WHERE value >= ?`, [i * (ROWS / CONCURRENT_READS)]));
    }
    const syncReadMs = Date.now() - syncReadStart;
    const syncReadValid = syncReadResults.every((r) => r != null && r.n > 0 && r.n <= TOTAL_ROWS);
    console.log(TAG, `${CONCURRENT_READS} sequential sync reads in ${syncReadMs}ms (${(syncReadMs / CONCURRENT_READS).toFixed(3)}ms/read) — valid: ${syncReadValid}`);

    // Sync large read (equivalent to the async large read above)
    const syncLargeStart = Date.now();
    const syncLargeRows = db.selectSync<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
    const syncLargeMs = Date.now() - syncLargeStart;
    if (syncLargeRows.length !== TOTAL_ROWS) throw new Error(`Sync large read: expected ${TOTAL_ROWS} rows, got ${syncLargeRows.length}`);
    console.log(TAG, `Sync large read: ${syncLargeRows.length} rows in ${syncLargeMs}ms (${(syncLargeMs / syncLargeRows.length).toFixed(4)}ms/row)`);

    // 5 sequential sync large reads
    const syncLargeConcurrentStart = Date.now();
    for (let i = 0; i < LARGE_CONCURRENT; i++) {
      const r = db.selectSync<{ id: number; value: number; label: string }>(`SELECT id, value, label FROM data`);
      if (r.length !== TOTAL_ROWS) throw new Error(`Sync large read ${i}: expected ${TOTAL_ROWS} rows, got ${r.length}`);
    }
    const syncLargeConcurrentMs = Date.now() - syncLargeConcurrentStart;
    console.log(TAG, `${LARGE_CONCURRENT}× sync large reads in ${syncLargeConcurrentMs}ms (${(syncLargeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row)`);

    await db.close();
    console.log(TAG, `All concurrency tests passed! (insert ${insertMs}ms/${(insertMs / ROWS).toFixed(3)}ms/row, reads ${readMs}ms/${(readMs / CONCURRENT_READS).toFixed(3)}ms/read, interleave ${interleaveMs}ms/${(interleaveMs / 30).toFixed(3)}ms/read, prep ${prepMs}ms/${(prepMs / PREP_COUNT).toFixed(3)}ms/read, largeRead ${largeReadMs}ms/${(largeReadMs / TOTAL_ROWS).toFixed(4)}ms/row, largeConcurrent ${largeConcurrentMs}ms/${(largeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row, syncReads ${syncReadMs}ms/${(syncReadMs / CONCURRENT_READS).toFixed(3)}ms/read, syncLargeRead ${syncLargeMs}ms/${(syncLargeMs / TOTAL_ROWS).toFixed(4)}ms/row, syncLargeConcurrent ${syncLargeConcurrentMs}ms/${(syncLargeConcurrentMs / (LARGE_CONCURRENT * TOTAL_ROWS)).toFixed(4)}ms/row)`);
  }

  // ── Benchmark (not part of testAll) ──────────────────────────────────────
  async testBench() {
    const TAG = '[Bench]';
    const COUNT = 5000;
    const db = freshDb('test_bench.db');

    await db.execute(`CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)`);
    await db.execute(`CREATE TABLE Benchmark (value TEXT)`);
    await db.execute(`INSERT INTO Benchmark VALUES ('hello')`);

    const bench = async (label: string, op: () => Promise<unknown>, n = COUNT) => {
      const start = Date.now();
      for (let i = 0; i < n; i++) await op();
      const ms = Date.now() - start;
      console.log(TAG, `${n}× ${label}: ${ms}ms (${(ms / n).toFixed(3)}ms/op)`);
    };

    await bench('async INSERT', () => db.execute(`INSERT INTO t (v) VALUES (?)`, [`val`]), COUNT / 10);
    await bench('async SELECT', () => db.select(`SELECT * FROM Benchmark`));
    await bench('async SELECT with param', () => db.get(`SELECT * FROM t LIMIT 1`));

    // sync
    const benchSync = (label: string, op: () => void, n = COUNT) => {
      const start = Date.now();
      for (let i = 0; i < n; i++) op();
      const ms = Date.now() - start;
      console.log(TAG, `${n}× ${label}: ${ms}ms (${(ms / n).toFixed(3)}ms/op)`);
    };
    benchSync('sync SELECT', () => db.selectSync(`SELECT * FROM Benchmark`));
    benchSync('sync SELECT with param', () => db.getSync(`SELECT * FROM t LIMIT 1`));

    await db.close();
    console.log(TAG, '✓ Benchmark complete');
  }
}

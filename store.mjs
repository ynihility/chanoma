// 部屋の保存先。CHANOMA_DB にファイルの場所を指定したときだけ、Node 標準の SQLite（node:sqlite）に書く。
// 指定がないときは何も書かず、今までどおりメモリだけで動く（null を返す）。
// サーバーは、部屋をメモリに持ったまま、変わるたびにここへ書く。起動のときに、ここから部屋を読み戻す。
// 問い合わせは、すべてプレースホルダ（?）付きで書き、文字列をつなげて作らない。

// 部屋の、番組以外の中身（投稿・試行の回数・時刻など）を JSON にする。番組は大きいので、別の表に1本ずつ置く
const META_KEYS = ['posts', 'tries', 'touchedAt', 'lastAt', 'members', 'invites', 'notifiedDay'];
const metaOf = (room) => JSON.stringify(Object.fromEntries(META_KEYS.filter((k) => room[k] !== undefined).map((k) => [k, room[k]])));

export async function openStore(file) {
  if (!file) return null;
  // node:sqlite は Node 22.13 以降で使える。指定したときだけ読み込むので、指定しなければ古い Node でも動く
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  // 書き込みの途中で止まっても壊れにくい書き方（WAL）にする
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, meta TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS programs (code TEXT NOT NULL, date TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (code, date));
    CREATE TABLE IF NOT EXISTS moves (old TEXT PRIMARY KEY, code TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS moves_code ON moves (code);
  `);
  const q = {
    putRoom: db.prepare('INSERT INTO rooms (code, meta) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET meta = excluded.meta'),
    dropRoom: db.prepare('DELETE FROM rooms WHERE code = ?'),
    dropPrograms: db.prepare('DELETE FROM programs WHERE code = ?'),
    putProgram: db.prepare('INSERT INTO programs (code, date, data) VALUES (?, ?, ?) ON CONFLICT(code, date) DO UPDATE SET data = excluded.data'),
    dropProgram: db.prepare('DELETE FROM programs WHERE code = ? AND date = ?'),
    renameRoom: db.prepare('UPDATE rooms SET code = ? WHERE code = ?'),
    renamePrograms: db.prepare('UPDATE programs SET code = ? WHERE code = ?'),
    putMove: db.prepare('INSERT INTO moves (old, code, at) VALUES (?, ?, ?) ON CONFLICT(old) DO UPDATE SET code = excluded.code, at = excluded.at'),
    repointMoves: db.prepare('UPDATE moves SET code = ? WHERE code = ?'),
    dropMove: db.prepare('DELETE FROM moves WHERE old = ?'),
    dropMovesTo: db.prepare('DELETE FROM moves WHERE code = ?'),
    allRooms: db.prepare('SELECT code, meta FROM rooms'),
    allPrograms: db.prepare('SELECT code, date, data FROM programs'),
    allMoves: db.prepare('SELECT old, code, at FROM moves'),
  };
  // いくつかの書き込みを、全部できるか全部やめるかにまとめる
  const inTransaction = (fn) => {
    db.exec('BEGIN');
    try {
      fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  return {
    saveRoom(code, room) {
      q.putRoom.run(code, metaOf(room));
    },
    deleteRoom(code) {
      inTransaction(() => {
        q.dropPrograms.run(code);
        q.dropRoom.run(code);
        q.dropMovesTo.run(code);
      });
    },
    saveProgram(code, date, program) {
      q.putProgram.run(code, date, JSON.stringify(program));
    },
    deleteProgram(code, date) {
      q.dropProgram.run(code, date);
    },
    // 部屋のコードを作り直す。番組も新しいコードへ移し、古いコードから新しいコードへの移り先を残す
    renameRoom(oldCode, newCode, at) {
      inTransaction(() => {
        q.renameRoom.run(newCode, oldCode);
        q.renamePrograms.run(newCode, oldCode);
        q.repointMoves.run(newCode, oldCode);
        q.putMove.run(oldCode, newCode, at);
      });
    },
    deleteMove(oldCode) {
      q.dropMove.run(oldCode);
    },
    // 保存してある部屋をすべて読む。読めない行は飛ばす（1行壊れていても、ほかの部屋は使えるように）
    load() {
      const rooms = new Map();
      for (const row of q.allRooms.all()) {
        try {
          rooms.set(row.code, { ...JSON.parse(row.meta), programs: new Map() });
        } catch {
          console.error('[store] 読めない部屋の行を飛ばしました');
        }
      }
      for (const row of q.allPrograms.all()) {
        const room = rooms.get(row.code);
        if (!room) continue;
        try {
          room.programs.set(row.date, JSON.parse(row.data));
        } catch {
          console.error('[store] 読めない番組の行を飛ばしました');
        }
      }
      const moves = new Map(q.allMoves.all().map((row) => [row.old, { code: row.code, at: row.at }]));
      return { rooms, moves };
    },
    close() {
      db.close();
    },
  };
}

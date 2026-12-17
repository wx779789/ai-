'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'booking.db');
const PORT = Number(process.env.PORT) || 3000;

// ---------- 数据库：建表 + 灌初始座位 ----------

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS seats (
    seat_id  TEXT PRIMARY KEY,
    location TEXT NOT NULL
  );
`);

// reservations 只记「谁占了哪个座、哪天、哪个时段」，座位本身有没有状态不在这里存
db.exec(`
  CREATE TABLE IF NOT EXISTS reservations (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    student_no       TEXT NOT NULL,
    seat_id          TEXT NOT NULL,
    reservation_date TEXT NOT NULL,
    time_slot        TEXT NOT NULL CHECK (time_slot IN ('上午','下午')),
    status           TEXT NOT NULL DEFAULT '有效' CHECK (status IN ('有效','已取消')),
    created_at       TEXT NOT NULL
  );
`);

// 部分唯一索引：只对 status='有效' 的行做唯一性判断
// 效果 = 同一座位 + 同一天 + 同一时段最多一条有效预约；已取消的记录可以无限多条
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_active_seat
  ON reservations(seat_id, reservation_date, time_slot) WHERE status='有效';
`);

// 座位固定 12 个：靠窗 S01-S04、中间 S05-S08、靠门 S09-S12
const SEATS = [
  ['S01', '靠窗1号'], ['S02', '靠窗2号'], ['S03', '靠窗3号'], ['S04', '靠窗4号'],
  ['S05', '中间1号'], ['S06', '中间2号'], ['S07', '中间3号'], ['S08', '中间4号'],
  ['S09', '靠门1号'], ['S10', '靠门2号'], ['S11', '靠门3号'], ['S12', '靠门4号']
];

const stmtSeedSeat = db.prepare('INSERT OR IGNORE INTO seats (seat_id, location) VALUES (?, ?)');
for (const [id, loc] of SEATS) {
  stmtSeedSeat.run(id, loc);
}

const seatCount = db.prepare('SELECT COUNT(*) AS n FROM seats').get().n;
console.log('[init] seats = ' + seatCount + ' | db = ' + DB_PATH);

// ---------- 静态文件服务（这一步没有页面，只是骨架） ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

// ---------- 座位查询接口 ----------

// 一次查完 12 个座位：占用与否只看 reservations 里有没有同座位+同日期+同时段+有效的记录
const stmtSeatStatus = db.prepare(`
  SELECT s.seat_id,
         s.location,
         CASE WHEN r.id IS NULL THEN 0 ELSE 1 END AS occupied
    FROM seats s
    LEFT JOIN reservations r
           ON r.seat_id = s.seat_id
          AND r.reservation_date = ?
          AND r.time_slot = ?
          AND r.status = '有效'
   ORDER BY s.seat_id ASC
`);

function sendJson(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function localToday() {
  const d = new Date();
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// 不只看格式，还挡掉 2026-02-30 这种不存在的日期
function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function handleSeats(url, req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: '该接口只支持 GET' });
    return;
  }

  const rawDate = url.searchParams.get('date');
  const rawSlot = url.searchParams.get('slot');
  const date = (rawDate === null || rawDate === '') ? localToday() : rawDate;
  const slot = (rawSlot === null || rawSlot === '') ? '上午' : rawSlot;

  if (!isValidDate(date)) {
    sendJson(res, 400, { ok: false, error: '日期格式应为 YYYY-MM-DD' });
    return;
  }
  if (slot !== '上午' && slot !== '下午') {
    sendJson(res, 400, { ok: false, error: '时段只能是「上午」或「下午」' });
    return;
  }

  const seats = stmtSeatStatus.all(date, slot).map(function (row) {
    return {
      seat_id: row.seat_id,
      location: row.location,
      occupied: Number(row.occupied) === 1
    };
  });

  sendJson(res, 200, { date: date, slot: slot, seats: seats });
}

// ---------- 预约提交接口 ----------

const stmtSeatExists = db.prepare('SELECT 1 AS ok FROM seats WHERE seat_id = ?');
const stmtActiveOne = db.prepare(
  "SELECT id FROM reservations WHERE seat_id = ? AND reservation_date = ? AND time_slot = ? AND status = '有效' LIMIT 1"
);
const stmtInsertReservation = db.prepare(
  "INSERT INTO reservations (student_no, seat_id, reservation_date, time_slot, status, created_at) VALUES (?, ?, ?, ?, '有效', ?)"
);

const MAX_BODY = 8 * 1024;
const CONFLICT_TEXT = '该座位在这个时段已被预约';

function toText(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function readBody(req, callback) {
  let raw = '';
  let size = 0;
  let done = false;
  req.on('data', function (chunk) {
    if (done) return;
    size += chunk.length;
    if (size > MAX_BODY) {
      done = true;
      callback('too-large');
      return;
    }
    raw += chunk.toString('utf8');
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    callback(null, raw);
  });
  req.on('error', function () {
    if (done) return;
    done = true;
    callback('read-error');
  });
}

// 校验顺序写死：必填 → 格式 → 座位存在 → 时段冲突，前面不过后面连库都不查
function handleCreateReservation(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '该接口只支持 POST' });
    return;
  }

  readBody(req, function (err, raw) {
    if (err) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' });
      return;
    }

    let body = null;
    try {
      body = JSON.parse(raw);
    } catch (e) {
      body = null;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' });
      return;
    }

    const studentNo = toText(body.student_no);
    const seatId = toText(body.seat_id);
    const date = toText(body.reservation_date);
    const slot = toText(body.time_slot);

    // ① 必填
    if (!studentNo) {
      sendJson(res, 400, { ok: false, error: '缺少学号' });
      return;
    }
    if (!seatId) {
      sendJson(res, 400, { ok: false, error: '缺少座位编号' });
      return;
    }
    if (!date) {
      sendJson(res, 400, { ok: false, error: '缺少预约日期' });
      return;
    }
    if (!slot) {
      sendJson(res, 400, { ok: false, error: '缺少时段' });
      return;
    }

    // ② 格式
    if (!isValidDate(date)) {
      sendJson(res, 400, { ok: false, error: '日期格式应为 YYYY-MM-DD' });
      return;
    }
    if (slot !== '上午' && slot !== '下午') {
      sendJson(res, 400, { ok: false, error: '时段只能是「上午」或「下午」' });
      return;
    }

    // ③ 座位必须存在
    if (!stmtSeatExists.get(seatId)) {
      sendJson(res, 400, { ok: false, error: '座位不存在' });
      return;
    }

    // ④ 已被占
    if (stmtActiveOne.get(seatId, date, slot)) {
      sendJson(res, 409, { ok: false, error: CONFLICT_TEXT });
      return;
    }

    try {
      const info = stmtInsertReservation.run(studentNo, seatId, date, slot, new Date().toISOString());
      sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    } catch (e) {
      // ④ 的查询和这次写入之间有窗口期，并发时靠唯一索引兜底，不许冒成 500
      const msg = String(e && e.message);
      if (msg.indexOf('UNIQUE') !== -1) {
        sendJson(res, 409, { ok: false, error: CONFLICT_TEXT });
        return;
      }
      console.error('[error] 写入预约失败:', msg);
      sendJson(res, 500, { ok: false, error: '写入失败，请稍后重试' });
    }
  });
}

// ---------- 我的预约：查询 / 取消 ----------

const stmtMyReservations = db.prepare(`
  SELECT r.id, r.student_no, r.seat_id,
         s.location AS seat_location,
         r.reservation_date, r.time_slot, r.status
    FROM reservations r
    LEFT JOIN seats s ON s.seat_id = r.seat_id
   WHERE r.student_no = ?
   ORDER BY r.reservation_date DESC,
            CASE r.time_slot WHEN '上午' THEN 0 ELSE 1 END ASC,
            r.id ASC
`);

const stmtReservationById = db.prepare('SELECT id, status FROM reservations WHERE id = ?');
const stmtCancelReservation = db.prepare(
  "UPDATE reservations SET status = '已取消' WHERE id = ? AND status = '有效'"
);

function mapMyReservation(row) {
  return {
    id: Number(row.id),
    student_no: row.student_no,
    seat_id: row.seat_id,
    seat_location: (row.seat_location === null || row.seat_location === undefined) ? null : String(row.seat_location),
    reservation_date: row.reservation_date,
    time_slot: row.time_slot,
    status: row.status
  };
}

function handleListReservations(url, req, res) {
  const raw = url.searchParams.get('student_no');
  const studentNo = (raw === null) ? '' : raw.trim();

  if (!studentNo) {
    sendJson(res, 400, { ok: false, error: '请提供学号' });
    return;
  }

  const list = stmtMyReservations.all(studentNo).map(mapMyReservation);
  sendJson(res, 200, list);
}

// 只改 status，永远不删记录
function handlePatchReservation(req, res, id) {
  if (req.method !== 'PATCH') {
    sendJson(res, 405, { ok: false, error: '该接口只支持 PATCH' });
    return;
  }

  readBody(req, function (err, raw) {
    if (err) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' });
      return;
    }

    let body = null;
    try {
      body = JSON.parse(raw);
    } catch (e) {
      body = null;
    }

    const keys = (body && typeof body === 'object' && !Array.isArray(body)) ? Object.keys(body) : null;
    if (!keys || keys.length !== 1 || keys[0] !== 'status' || body.status !== '已取消') {
      sendJson(res, 400, { ok: false, error: '只接受 {"status":"已取消"}' });
      return;
    }

    const row = stmtReservationById.get(id);
    if (!row) {
      sendJson(res, 404, { ok: false, error: '找不到该预约' });
      return;
    }

    // 已经是「已取消」就什么都不写，回来的 changed 是 false
    const info = stmtCancelReservation.run(id);
    const changed = Number(info.changes) > 0;

    sendJson(res, 200, { ok: true, changed: changed });
  });
}

const server = http.createServer(function (req, res) {
  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    sendText(res, 400, '400 Bad Request');
    return;
  }

  if (pathname === '/api/seats') {
    handleSeats(url, req, res);
    return;
  }

  if (pathname === '/api/reservations') {
    if (req.method === 'GET') {
      handleListReservations(url, req, res);
      return;
    }
    handleCreateReservation(req, res);
    return;
  }

  const reservationOne = pathname.match(/^\/api\/reservations\/(\d+)$/);
  if (reservationOne) {
    handlePatchReservation(req, res, Number(reservationOne[1]));
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: '接口不存在' });
    return;
  }

  if (pathname === '/') {
    pathname = '/index.html';
  }

  // normalize 之后必须仍在 ROOT 之内，挡掉 ../ 越界
  const filePath = path.normalize(path.join(ROOT, pathname));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    sendText(res, 403, '403 Forbidden');
    return;
  }

  fs.stat(filePath, function (err, stat) {
    if (err || !stat.isFile()) {
      sendText(res, 404, '404 Not Found');
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[http] listening on http://0.0.0.0:' + PORT);
});

function shutdown() {
  server.close(function () {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

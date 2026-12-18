/**
 * สรุปยอดผู้ใช้แอปแยกตามแพลตฟอร์ม + เวอร์ชัน วันละครั้ง จากตาราง devices
 * เก็บในตาราง app_version_stats (SQL : mymoph-api/docs/app_version_stats.sql)
 *
 * - ต้องสรุปก่อนเที่ยงคืน (index.js สั่ง 23:55 น.) : devices เก็บแค่ last_login ครั้งล่าสุด
 *   ถ้าสรุปหลังเที่ยงคืน คนที่เปิดแอปเช้าวันใหม่จะหายจากยอดของเมื่อวาน
 * - สรุปซ้ำวันเดิมได้ : แทนที่ยอดของวันนั้นทั้งชุด
 * - เก็บเฉพาะจำนวนคน ไม่มี cid / device_id
 * - ใช้นาฬิกาของฐานข้อมูล (CURDATE / NOW) เพราะ last_login เขียนด้วยนาฬิกาเดียวกัน
 */
const MAX_ATTEMPTS = 3;
const RETRY_MS = 60 * 1000;

const SUMMARY_SQL = `
  SELECT DATE_FORMAT(NOW(), '%Y-%m-%d') AS stat_date,
         DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS captured_at,
         x.platform, x.version_name AS app_version,
         COUNT(DISTINCT CASE WHEN x.last_login >= CURDATE() THEN x.cid END) AS users_today,
         COUNT(DISTINCT CASE WHEN x.last_login >= NOW() - INTERVAL 7 DAY THEN x.cid END) AS users_7d,
         COUNT(DISTINCT x.cid) AS users_30d
    FROM (
      SELECT cid, last_login,
             CASE WHEN os IN ('iOS', 'iPadOS') THEN 'ios'
                  WHEN service = 'HMS' THEN 'huawei'
                  WHEN os = 'Android' THEN 'android'
                  ELSE 'other' END AS platform,
             CASE WHEN CHAR_LENGTH(app_version) <= 20 AND app_version REGEXP '^[0-9]+([.][0-9]+)+$'
                  THEN app_version ELSE 'unknown' END AS version_name
        FROM devices
       WHERE status = 'ONLINE' AND last_login >= NOW() - INTERVAL 30 DAY
    ) x
   GROUP BY x.platform, x.version_name`;

function createAppVersionStats(options) {
  const db = options.db;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log || ((event, data) => console.log(`${event} ${JSON.stringify(data)}`));

  async function capture() {
    const [found] = await db.raw(SUMMARY_SQL);
    const rows = found.map((r) => Object.assign({}, r));
    // ไม่มีผู้ใช้เลยใน 30 วัน = ผิดปกติ ; ไม่ลบยอดที่มีอยู่
    if (!rows.length) return { rows: 0 };
    const date = rows[0].stat_date;
    await db.transaction(async (trx) => {
      await trx('app_version_stats').where('stat_date', date).del();
      await trx('app_version_stats').insert(rows);
    });
    return { date, rows: rows.length, users30d: rows.reduce((sum, r) => sum + Number(r.users_30d), 0) };
  }

  /** ไม่ reject : พลาดแล้วลองใหม่ เพราะวันที่ผ่านไปแล้วย้อนเก็บไม่ได้ */
  async function runOnce() {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await capture();
        log(result.rows ? 'APP_VERSION_STATS_OK' : 'APP_VERSION_STATS_EMPTY', result);
        return result;
      } catch (e) {
        const code = String((e && e.code) || 'ERROR').slice(0, 60);
        log('APP_VERSION_STATS_FAIL', { attempt, code, message: String((e && (e.sqlMessage || e.message)) || '').slice(0, 150) });
        // ยังไม่ได้สร้างตาราง : ลองใหม่ก็ไม่ช่วย
        if (code === 'ER_NO_SUCH_TABLE' || attempt >= MAX_ATTEMPTS) return { failed: code };
        await sleep(RETRY_MS);
      }
    }
  }

  return { runOnce };
}

module.exports = { createAppVersionStats };

/**
 * สรุปยอดผู้ใช้แอปแยกตามแพลตฟอร์ม + เวอร์ชัน วันละครั้ง จากตาราง devices
 * เก็บในตาราง app_version_stats (SQL : mymoph-api/docs/app_version_stats.sql)
 *
 * - ต้องสรุปก่อนเที่ยงคืน (index.js สั่ง 23:55 น.) : devices เก็บแค่ last_login ครั้งล่าสุด
 *   ถ้าสรุปหลังเที่ยงคืน คนที่เปิดแอปเช้าวันใหม่จะหายจากยอดของเมื่อวาน
 * - สรุปซ้ำวันเดิมได้ : แทนที่ยอดของวันนั้นทั้งชุด
 * - เก็บเฉพาะจำนวนคน ไม่มี cid / device_id
 * - ใช้นาฬิกาของฐานข้อมูล (CURDATE / NOW) เพราะ last_login เขียนด้วยนาฬิกาเดียวกัน
 *
 * สรุปเสร็จแล้วส่งยอดไปเว็บ MyMOPH (หน้า /manage/app-versions) ที่ POST /app-version-stats ของ MyMOPH Public API
 * - ใช้ MYMOPH_PUBLIC_API_KEY ตัวเดียวกับ public-content-sync.js ; key ต้องมี scope app-version-stats:write
 * - ส่งย้อนหลัง 31 วันทุกครั้ง (เว็บแทนที่ยอดวันเดิม) : วันที่ส่งไม่สำเร็จจะถูกตามเก็บในรอบถัดไป
 * - ส่งไม่สำเร็จไม่กระทบยอดในตาราง ; ไม่พิมพ์ API key ลง log
 */
const axios = require('axios').default;

const DEFAULT_BASE_URL = 'https://mymoph.moph.go.th/api/v1/public';
const MAX_ATTEMPTS = 3;
const RETRY_MS = 60 * 1000;

// 31 วันรวมวันนี้ = จำนวนวันสูงสุดที่เว็บรับต่อครั้ง ; เวลาเป็น epoch ไม่ขึ้นกับ timezone ของ connection
const PUSH_SQL = `
  SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') AS stat_date, platform, app_version,
         users_today, users_7d, users_30d, UNIX_TIMESTAMP(captured_at) AS captured_epoch
    FROM app_version_stats
   WHERE stat_date > CURDATE() - INTERVAL 31 DAY AND stat_date <= CURDATE()
   ORDER BY stat_date, platform, app_version`;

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
  const env = options.env || process.env;
  const http = options.http || axios;
  const apiKey = (env.MYMOPH_PUBLIC_API_KEY || '').trim();
  const baseUrl = (env.MYMOPH_PUBLIC_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');

  async function loadDays() {
    const [rows] = await db.raw(PUSH_SQL);
    const days = new Map();
    for (const r of rows) {
      const capturedAt = new Date(Number(r.captured_epoch) * 1000).toISOString();
      if (!days.has(r.stat_date)) days.set(r.stat_date, { date: r.stat_date, capturedAt, rows: [] });
      days.get(r.stat_date).rows.push({
        platform: r.platform,
        version: r.app_version,
        usersToday: r.users_today,
        users7d: r.users_7d,
        users30d: r.users_30d,
      });
    }
    return [...days.values()];
  }

  /** ไม่ reject */
  async function push() {
    if (!apiKey) {
      log('APP_VERSION_PUSH_DISABLED', { reason: 'MYMOPH_PUBLIC_API_KEY not set' });
      return { skipped: 'no_api_key' };
    }
    for (let attempt = 1; ; attempt++) {
      let info;
      let retry = true;
      try {
        const res = await http.request({
          method: 'POST',
          url: `${baseUrl}/app-version-stats`,
          headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
          data: { days: await loadDays() },
          timeout: 30000,
          maxRedirects: 0,
          validateStatus: () => true,
        });
        if (res.status === 200 && res.data && res.data.ok === true) {
          const result = { days: res.data.days, rows: res.data.rows };
          log('APP_VERSION_PUSH_OK', result);
          return result;
        }
        const error = (res.data && res.data.error) || {};
        info = { status: res.status, code: String(error.code || 'HTTP_ERROR').slice(0, 60), message: String(error.message || '').slice(0, 150) };
        // 4xx (key / scope / ข้อมูลผิด) : ลองใหม่ก็ได้ผลเดิม
        retry = res.status === 429 || res.status >= 500;
      } catch (e) {
        info = { status: null, code: String((e && e.code) || 'ERROR').slice(0, 60) };
      }
      log('APP_VERSION_PUSH_FAIL', Object.assign({ attempt }, info));
      if (!retry || attempt >= MAX_ATTEMPTS) return { failed: info.code };
      await sleep(RETRY_MS);
    }
  }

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
        if (result.rows) await push();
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

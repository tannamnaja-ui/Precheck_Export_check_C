// ============================================================
// Backend API Example (Node.js + Express)
// ============================================================
// คุณต้องติดตั้ง dependencies ก่อน:
// npm install express mysql2 pg cors
//
// วิธีรัน:
// node api_example_nodejs.js
// ============================================================

const express = require('express');
const _mysqlBase = require('mysql2/promise');
// Wrap createConnection to always use dateStrings:true — prevents DATE columns from
// being returned as JS Date objects which shift by timezone offset in JSON.stringify
// และดัก error ของตัวเชื่อมต่อไว้ด้วย ถ้าฝั่งฐานข้อมูลตัดสายระหว่างทาง (ECONNRESET)
// แล้วไม่มีใครดัก Node จะปิดโปรเซสทั้งตัว = เซิร์ฟเวอร์ดับกลางการใช้งาน
const mysql = {
    ..._mysqlBase,
    createConnection: async (cfg) => {
        const conn = await _mysqlBase.createConnection({ dateStrings: true, ...cfg });
        conn.on('error', e => console.error('[mysql] การเชื่อมต่อมีปัญหา:', (e && (e.code || e.message)) || e));
        return conn;
    }
};
const { Client: _PgClientBase } = require('pg');
// pg จะ emit 'error' บนตัว client เมื่อการเชื่อมต่อถูกตัดระหว่างทาง
// ทั้งไฟล์สร้าง client ไว้ 131 จุด ไม่มีจุดไหนดักไว้เลย ถ้าไม่ดักที่นี่
// error event ที่ไม่มีคนรับจะทำให้ Node ปิดโปรเซสทั้งตัวทันที
// คำสั่งที่ค้างอยู่จะถูก reject ตามปกติ endpoint จึงตอบ error กลับไปได้เอง
class PgClient extends _PgClientBase {
    constructor(cfg) {
        super(cfg);
        this.on('error', e => console.error('[pg] การเชื่อมต่อมีปัญหา:', (e && (e.code || e.message)) || e));
    }
}
// pg คืนคอลัมน์ DATE/TIMESTAMP เป็น JS Date ที่เที่ยงคืนตามเวลาเครื่อง
// พอ JSON.stringify จะกลายเป็น ISO แบบ UTC ซึ่งไทยเป็น UTC+7 จึงถอยไป 1 วันเสมอ
// (เช่น 2026-09-16 -> "2026-09-15T17:00:00.000Z")
// ให้คืนเป็นข้อความดิบจากฐานข้อมูลแทน เทียบเท่า dateStrings:true ของฝั่ง mysql2
const _pgTypes = require('pg').types;
_pgTypes.setTypeParser(1082, v => v);   // date
_pgTypes.setTypeParser(1114, v => v);   // timestamp without time zone
_pgTypes.setTypeParser(1184, v => v);   // timestamp with time zone
// ตาข่ายรับชั้นสุดท้าย — ไม่ให้ข้อผิดพลาดที่หลุดออกมานอกเส้นทางปกติทำให้ทั้งเซิร์ฟเวอร์ดับ
// ทุกคำขอเปิดการเชื่อมต่อฐานข้อมูลของตัวเองและปิดเอง ไม่มีสถานะร่วมที่ค้างข้ามคำขอ
// การทำงานต่อจึงปลอดภัยกว่าการดับทั้งตัวแล้วให้เจ้าหน้าที่มาเปิดใหม่เอง
// (ยังพิมพ์ log ไว้เต็ม ๆ จะได้ตามไปแก้ต้นเหตุได้)
process.on('uncaughtException', e => {
    console.error('[ข้อผิดพลาดที่ไม่ได้ดัก]', (e && (e.stack || e.message)) || e);
});
process.on('unhandledRejection', e => {
    console.error('[promise ที่ไม่ได้ดัก]', (e && (e.stack || e.message)) || e);
});

const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// opitemrece.hos_guid เป็น primary key ชนิด varchar(38) และไม่มีค่าเริ่มต้นให้
// HOSxP เก็บเป็น GUID ตัวพิมพ์ใหญ่ในวงเล็บปีกกา เช่น {F26FE607-5FE1-47A1-B45F-8435569ABA15}
// ทุกครั้งที่ Tools เพิ่มบรรทัดค่าใช้จ่าย ต้องสร้างค่านี้ไปด้วย ไม่งั้นจะติด not-null
// และห้ามใช้ค่าคงที่ซ้ำกัน เพราะเป็น primary key ทั้งยังเป็นตัวอ้างอิงของ opi_dispense
// กับ opd_opi_hos_guid_transfer ตอนยกเลิกรายการ
function newHosGuid() {
    return '{' + crypto.randomUUID().toUpperCase() + '}';
}

const app = express();
const PORT = 3002;

// When running as pkg .exe, serve HTML files from same folder as the .exe
// When running as node, serve from current directory
const staticDir = process.pkg ? path.dirname(process.execPath) : __dirname;

// Middleware
app.use(cors());
// limit เผื่อไว้ — body ที่เข้ารหัสแล้วโตกว่าเดิมราว 35% (base64 + GCM tag)
app.use(express.json({ limit: '25mb' }));

// ============================================================================
// Security layer — API token + payload encryption
// ----------------------------------------------------------------------------
//  - token รูปแบบ <รหัสสถานพยาบาล><สุ่ม 10 หลัก> gen ที่หน้าการเชื่อมต่อ
//    เก็บเป็นไฟล์ preex-token.json ข้าง server.exe (service รันเป็น LocalSystem
//    จึงเขียนไฟล์ใน Program Files ได้)
//  - ทุก endpoint ยกเว้น bootstrap ต้องส่ง header X-PreEX-Token ให้ตรง
//    ไม่งั้นตอบ 401 (คนก๊อป URL ไปยิง Postman เปล่า ๆ จะไม่ได้ข้อมูล)
//  - payload เข้ารหัส AES-256-GCM ด้วย key = SHA-256(token) ทั้งขาไปและขากลับ
//    ฝั่งหน้าเว็บถอดให้อัตโนมัติใน api_guard.js จอจึงแสดงผลปกติ
// ============================================================================

const TOKEN_FILE = path.join(staticDir, 'preex-token.json');
const TOKEN_HEADER = 'x-preex-token';

// endpoint ที่ต้องเรียกได้ก่อนมี token (ใช้ตั้งค่า/ล็อกอิน/gen token)
// ทั้งหมดต้องแนบ user+password ฐานข้อมูลมาใน body อยู่แล้ว จึงไม่ได้เปิดโล่ง
const OPEN_ENDPOINTS = new Set([
    '/test-connection',
    '/get-hospital-name',
    '/login',
    '/bms-session-login',
    '/generate-token',
    '/token-status',
    '/db-config-status',
    '/db-config-save',
    '/shutdown'
]);

function readToken() {
    try {
        const obj = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
        return (obj && typeof obj.token === 'string' && obj.token) ? obj : null;
    } catch (e) {
        return null;
    }
}

function writeToken(obj) {
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

// สุ่ม 10 หลัก ตัดตัวที่สับสนออก (I, O, 0, 1)
function randomSuffix(len) {
    const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
    return out;
}

function keyFromToken(token) {
    return crypto.createHash('sha256').update(token, 'utf8').digest();
}

function encryptPayload(plainObj, token) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', keyFromToken(token), iv);
    const data = Buffer.concat([c.update(JSON.stringify(plainObj), 'utf8'), c.final()]);
    return { __enc: 1, iv: iv.toString('hex'), data: data.toString('base64'), tag: c.getAuthTag().toString('hex') };
}

function decryptPayload(env, token) {
    const d = crypto.createDecipheriv('aes-256-gcm', keyFromToken(token), Buffer.from(env.iv, 'hex'));
    d.setAuthTag(Buffer.from(env.tag, 'hex'));
    const out = Buffer.concat([d.update(Buffer.from(env.data, 'base64')), d.final()]);
    return JSON.parse(out.toString('utf8'));
}

// ---------------------------------------------------------------- middleware
app.use('/api', (req, res, next) => {
    const stored = readToken();

    // ยังไม่เคย gen token -> ปล่อยผ่านทั้งหมด เพื่อให้เครื่องที่อัปเกรดมายังใช้ได้
    // จนกว่าจะไปกด "สร้าง Token" ที่หน้าการเชื่อมต่อ
    if (!stored) return next();

    const isOpen = OPEN_ENDPOINTS.has(req.path);
    const sent = req.get(TOKEN_HEADER);
    const authed = !!sent && sent === stored.token;

    if (!isOpen && !authed) {
        return res.status(401).json({
            success: false,
            error: 'unauthorized: ต้องแนบ header X-PreEX-Token ที่ถูกต้อง'
        });
    }

    const encryptedBody = !!(req.body && req.body.__enc === 1);

    // bootstrap endpoint ก็ถูกเข้ารหัสมาด้วยถ้าเครื่องนั้นมี token แล้ว
    // จึงต้องถอดตรงนี้เหมือนกัน ไม่งั้น endpoint จะได้ body เป็น envelope เปล่า ๆ
    if (encryptedBody) {
        if (!authed) {
            return res.status(400).json({
                success: false,
                error: 'body ถูกเข้ารหัสแต่ token ไม่ถูกต้อง จึงถอดรหัสไม่ได้'
            });
        }
        try {
            req.body = decryptPayload(req.body, stored.token);
        } catch (e) {
            return res.status(400).json({ success: false, error: 'decrypt failed' });
        }
        // ขากลับก็เข้ารหัสด้วย key เดียวกัน
        const origJson = res.json.bind(res);
        res.json = (payload) => origJson(encryptPayload(payload, stored.token));
    }
    next();
});

// ============================================================================
// ค่าเชื่อมต่อฐานข้อมูลที่เก็บไว้ฝั่งเซิร์ฟเวอร์
// ----------------------------------------------------------------------------
// เดิมค่าเชื่อมต่อเก็บใน localStorage ของเบราว์เซอร์แต่ละเครื่อง
// พอใช้งานแบบเซิร์ฟเวอร์กลาง (เช่น http://192.168.100.108:3002) จะมีปัญหา
//   - ผู้ใช้ทุกเครื่องต้องกรอก host/user/password ของฐานข้อมูลเอง
//   - ล้าง cache หรือเปลี่ยนเครื่อง = ใช้งานไม่ได้ทันที
//   - password ฐานข้อมูลกระจายไปอยู่ทุกเครื่อง
//
// เปลี่ยนมาเก็บที่เซิร์ฟเวอร์ไฟล์เดียว ตั้งครั้งเดียวจบ
// แล้วให้ middleware เติมค่าลงใน body ของทุก request ที่เรียก /api/
// endpoint เดิมทั้งหมดจึงทำงานได้โดยไม่ต้องแก้ และเครื่องลูกข่ายไม่ต้องรู้ password
// ============================================================================
const DBCFG_FILE = path.join(staticDir, 'preex-dbconfig.json');

// ไฟล์ค่าเชื่อมต่อเดิมของ hosxp_checker ที่หลาย รพ. ตั้งไว้อยู่แล้ว
// ใช้ชื่อฟิลด์คนละแบบ (db_type / db / pass) จึงต้องแปลงก่อนใช้
const LEGACY_DBCFG_FILE = path.join(staticDir, 'hosxp_checker', '.config.json');

function readLegacyDbConfig() {
    try {
        const o = JSON.parse(fs.readFileSync(LEGACY_DBCFG_FILE, 'utf8'));
        if (!o || !o.host || !o.db) return null;
        const t = String(o.db_type || '').toLowerCase();
        return {
            host: String(o.host),
            port: String(o.port || (t.indexOf('pg') === 0 ? 5432 : 3306)),
            database: String(o.db),
            user: String(o.user || ''),
            password: String(o.pass === undefined || o.pass === null ? '' : o.pass),
            // hosxp_checker เขียนว่า pgsql ส่วนโปรแกรมนี้ใช้ postgresql
            type: (t.indexOf('pg') === 0 || t.indexOf('postgres') === 0) ? 'postgresql' : 'mysql',
            fromLegacy: true
        };
    } catch (e) {
        return null;
    }
}

// ลำดับ: ไฟล์ที่ตั้งผ่านหน้าเว็บก่อน ถ้ายังไม่เคยตั้งค่อยใช้ของ hosxp_checker
// เครื่องที่ตั้ง hosxp_checker ไว้อยู่แล้วจึงใช้งานได้ทันทีโดยไม่ต้องตั้งซ้ำ
function readDbConfig() {
    try {
        const o = JSON.parse(fs.readFileSync(DBCFG_FILE, 'utf8'));
        if (o && o.host && o.database) return o;
    } catch (e) { /* ยังไม่เคยตั้งค่าผ่านหน้าเว็บ */ }
    return readLegacyDbConfig();
}

function writeDbConfig(cfg) {
    fs.writeFileSync(DBCFG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

// เติมค่าเชื่อมต่อให้ทุก request ที่ยังไม่ได้ส่งมาครบ
// ถ้าเครื่องลูกข่ายส่ง host/user/password มาเองก็ใช้ของเขา (เข้ากันได้กับรุ่นเดิม)
app.use('/api', (req, res, next) => {
    const cfg = readDbConfig();
    if (cfg && req.body && typeof req.body === 'object' && req.body.__enc !== 1) {
        const b = req.body;
        if (!b.host)     b.host = cfg.host;
        if (!b.port)     b.port = cfg.port;
        if (!b.database) b.database = cfg.database;
        if (!b.user)     b.user = cfg.user;
        if (b.password === undefined || b.password === null || b.password === '') b.password = cfg.password;
        if (!b.type)     b.type = cfg.type;
    }
    next();
});

// สถานะค่าเชื่อมต่อของเซิร์ฟเวอร์ — ไม่คืน password ออกไป
app.post('/api/db-config-status', (req, res) => {
    const cfg = readDbConfig();
    if (!cfg) return res.json({ success: true, configured: false });
    res.json({
        success: true,
        configured: true,
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        type: cfg.type,
        savedAt: cfg.savedAt || null
    });
});

// บันทึกค่าเชื่อมต่อลงเซิร์ฟเวอร์ (ผู้ดูแลตั้งครั้งเดียว)
// ทดสอบเชื่อมต่อให้ผ่านก่อน จะได้ไม่บันทึกค่าที่ใช้ไม่ได้ทับของเดิม
app.post('/api/db-config-save', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body || {};
        if (!host || !port || !database || !user) {
            return res.json({ success: false, error: 'กรอกข้อมูลการเชื่อมต่อให้ครบก่อน' });
        }
        const cfg = { host, port: String(port), database, user, password: password || '', type: type || 'postgresql' };

        try {
            await fsRun(cfg, 'SELECT 1 AS ok', []);
        } catch (e) {
            return res.json({ success: false, error: 'เชื่อมต่อฐานข้อมูลไม่ได้: ' + e.message });
        }

        cfg.savedAt = new Date().toISOString();
        writeDbConfig(cfg);
        res.json({ success: true, message: 'บันทึกค่าเชื่อมต่อลงเซิร์ฟเวอร์แล้ว เครื่องลูกข่ายไม่ต้องตั้งค่าเอง' });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ------------------------------------------------------------- token endpoints

// มี token อยู่แล้วหรือยัง (ไม่คืนค่า token เต็ม)
app.post('/api/token-status', (req, res) => {
    const stored = readToken();
    if (!stored) return res.json({ success: true, configured: false });
    res.json({
        success: true,
        configured: true,
        hospitalCode: stored.hospitalCode || '',
        masked: stored.token.slice(0, 5) + '*'.repeat(Math.max(0, stored.token.length - 5)),
        createdAt: stored.createdAt || ''
    });
});

// สร้าง token ใหม่ — อ่านรหัสสถานพยาบาลจาก opdconfig แล้วต่อด้วยสุ่ม 10 หลัก
app.post('/api/generate-token', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        let hospitalCode = '', hospitalName = '';

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 5000 });
            await client.connect();
            const r = await client.query('SELECT hospitalcode, hospitalname FROM opdconfig LIMIT 1');
            await client.end();
            if (r.rows.length) { hospitalCode = r.rows[0].hospitalcode || ''; hospitalName = r.rows[0].hospitalname || ''; }
        } else {
            const conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 5000 });
            const [rows] = await conn.execute('SELECT hospitalcode, hospitalname FROM opdconfig LIMIT 1');
            await conn.end();
            if (rows.length) { hospitalCode = rows[0].hospitalcode || ''; hospitalName = rows[0].hospitalname || ''; }
        }

        hospitalCode = String(hospitalCode).trim();
        if (!hospitalCode) {
            return res.json({ success: false, error: 'อ่านรหัสสถานพยาบาลจากตาราง opdconfig ไม่ได้' });
        }

        const token = hospitalCode + randomSuffix(10);
        writeToken({ token, hospitalCode, hospitalName, createdAt: new Date().toISOString() });
        res.json({ success: true, token, hospitalCode, hospitalName });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ------------------------------------------------------------ BMS session login

// ยืนยัน BMS Session ID กับ HOSxP แล้วคืนข้อมูลผู้ใช้
// ทำฝั่ง server เพื่อเลี่ยงปัญหา CORS ของ hosxp.net
app.post('/api/bms-session-login', async (req, res) => {
    try {
        const sessionId = String((req.body && req.body.sessionId) || '').trim();
        if (!sessionId) return res.json({ success: false, error: 'ไม่พบ BMS Session ID' });

        const url = `https://hosxp.net/phapi/PasteJSON?Action=GET&code=${encodeURIComponent(sessionId)}`;
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 15000);
        let data;
        try {
            const r = await fetch(url, {
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                signal: ctrl.signal
            });
            data = await r.json();
        } finally {
            clearTimeout(tid);
        }

        if (!data || data.MessageCode !== 200) {
            const code = data ? data.MessageCode : 'n/a';
            const msg = (code === 500)
                ? 'BMS Session หมดอายุแล้ว กรุณา login ใหม่จาก HOSxP'
                : `ยืนยัน BMS Session ไม่สำเร็จ (MessageCode: ${code})`;
            return res.json({ success: false, error: msg, messageCode: code });
        }

        const ui = (data.result && data.result.user_info) || {};
        const kv = (data.result && data.result.key_value) || {};
        res.json({
            success: true,
            name: ui.name || '',
            location: ui.location || '',
            doctorCode: ui.doctor_code || '',
            apiUrl: kv['hosxp.api_url'] || ui['hosxp.api_url'] || ui.bms_url || '',
            hasAuthKey: !!(kv['hosxp.api_auth_key'] || ui['hosxp.api_auth_key'] || ui.bms_session_code)
        });
    } catch (error) {
        res.json({ success: false, error: 'เชื่อมต่อ hosxp.net ไม่ได้: ' + error.message });
    }
});

// Redirect finance_first.html to new finance dashboard
app.get('/finance_first.html', (req, res) => {
    res.redirect('/new_finance_dashboard/');
});

// Redirect basic_data.html to hosxp_checker
app.get('/basic_data.html', (req, res) => {
    res.redirect('/hosxp_checker/index.html');
});

// Serve new finance dashboard (React build) under /new_finance_dashboard/
const dashboardDist = process.pkg
    ? path.join(path.dirname(process.execPath), 'new_finance_dashboard', 'dist')
    : path.join(__dirname, 'new_finance_dashboard', 'dist');
app.use('/new_finance_dashboard', express.static(dashboardDist));
app.use('/new_finance_dashboard', (req, res) => {
    res.sendFile(path.join(dashboardDist, 'index.html'));
});

app.use(express.static(staticDir, {
    setHeaders: (res, filePath) => {
        // .js/.css ก็ห้ามแคช ไม่งั้นแก้โค้ดแล้วเบราว์เซอร์ยังใช้ไฟล์เดิมค้างอยู่
        if (/\.(html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store');
    }
}));

// Helper: build hipdata_code filter (FDH uses UCS+WEL)
function hipdataFilter(code) {
    if (code === 'FDH') return `hipdata_code IN ('UCS','WEL')`;
    if (code === 'ECLAIM') return `hipdata_code IN ('UCS','WEL','LGO','OFC','STP','')`;
    return `hipdata_code='${code}'`;
}

// ขอเวลาประมวลผลต่อคำสั่งเพิ่ม สำหรับแฟ้มที่ข้อมูลเยอะ
// ต้องสั่งในทรานแซกชันเดียวกับคำสั่งจริง เพราะถ้าต่อผ่าน pgbouncer
// การ SET แบบลอย ๆ อาจไปตกที่คนละคอนเนกชันกับตอนรัน query
async function pgQueryLong(client, sql, params, ms) {
    const limit = ms || 180000;   // ปริยาย 3 นาที
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL statement_timeout = ' + limit);
        const result = await client.query(sql, params);
        await client.query('COMMIT');
        return result;
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ปิดไปแล้วก็ไม่เป็นไร */ }
        throw e;
    }
}

// ==================== API Endpoints ====================

// 1. ทดสอบการเชื่อมต่อฐานข้อมูล
app.post('/api/test-connection', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;

        if (type === 'postgresql') {
            // PostgreSQL Connection
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 5000 // 5 second timeout
            });

            await client.connect();
            await client.query('SELECT 1'); // Simple test query
            await client.end();

            res.json({
                success: true,
                message: 'เชื่อมต่อฐานข้อมูล PostgreSQL สำเร็จ'
            });
        } else {
            // MySQL Connection (default)
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 5000 // 5 second timeout
            });

            await connection.ping();
            await connection.end();

            res.json({
                success: true,
                message: 'เชื่อมต่อฐานข้อมูล MySQL สำเร็จ'
            });
        }

    } catch (error) {
        console.error('Connection error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 2. ดึงชื่อโรงพยาบาลจาก opdconfig
app.post('/api/get-hospital-name', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;

        if (type === 'postgresql') {
            // PostgreSQL
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 5000
            });

            await client.connect();
            const result = await client.query('SELECT hospitalname FROM opdconfig LIMIT 1');
            await client.end();

            if (result.rows.length > 0) {
                res.json({
                    success: true,
                    hospitalname: result.rows[0].hospitalname
                });
            } else {
                res.json({
                    success: false,
                    error: 'ไม่พบข้อมูลในตาราง opdconfig'
                });
            }
        } else {
            // MySQL
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 5000
            });

            const [rows] = await connection.execute(
                'SELECT hospitalname FROM opdconfig LIMIT 1'
            );

            await connection.end();

            if (rows.length > 0) {
                res.json({
                    success: true,
                    hospitalname: rows[0].hospitalname
                });
            } else {
                res.json({
                    success: false,
                    error: 'ไม่พบข้อมูลในตาราง opdconfig'
                });
            }
        }

    } catch (error) {
        console.error('Query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 3. ดึงรายการสิทธิการรักษา (pttype)
app.post('/api/get-pttype-list', async (req, res) => {
    try {
        const { host, port, database, user, password, type, hipdata_code, hipdata_codes } = req.body;

        // Support single hipdata_code or multiple hipdata_codes array
        const codesArray = hipdata_codes && Array.isArray(hipdata_codes) && hipdata_codes.length > 0
            ? hipdata_codes
            : [hipdata_code || 'SSS'];

        if (type === 'postgresql') {
            // PostgreSQL
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 5000
            });

            await client.connect();
            const placeholders = codesArray.map((_, i) => `$${i + 1}`).join(',');
            const result = await client.query(
                `SELECT p.pttype, p.name FROM pttype p WHERE p.isuse='Y' AND p.hipdata_code IN (${placeholders}) ORDER BY p.pttype`,
                codesArray
            );
            await client.end();

            res.json({
                success: true,
                data: result.rows
            });
        } else {
            // MySQL
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 5000
            });

            const placeholders = codesArray.map(() => '?').join(',');
            const [rows] = await connection.execute(
                `SELECT p.pttype, p.name FROM pttype p WHERE p.isuse='Y' AND p.hipdata_code IN (${placeholders}) ORDER BY p.pttype`,
                codesArray
            );

            await connection.end();

            res.json({
                success: true,
                data: rows
            });
        }

    } catch (error) {
        console.error('Query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 4. ดึงข้อมูลผู้ป่วยตามช่วงวันที่
app.post('/api/get-patient-data', async (req, res) => {
    try {
        const { host, port, database, user, password, fundType, dateFrom, dateTo } = req.body;

        const connection = await mysql.createConnection({
            host: host,
            port: port,
            user: user,
            password: password,
            database: database
        });

        // ตัวอย่าง Query (ปรับให้เหมาะกับโครงสร้างฐานข้อมูลของคุณ)
        const query = `
            SELECT
                hn,
                CONCAT(pname, fname, ' ', lname) as patient_name,
                vstdate as visit_date,
                income as amount,
                status
            FROM ovst
            WHERE vstdate BETWEEN ? AND ?
            LIMIT 100
        `;

        const [rows] = await connection.execute(query, [dateFrom, dateTo]);
        await connection.end();

        res.json({
            success: true,
            data: rows,
            count: rows.length
        });

    } catch (error) {
        console.error('Query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 4. ดึงสถิติข้อมูล (Dashboard)
app.post('/api/get-statistics', async (req, res) => {
    try {
        const { host, port, database, user, password, fundType, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;

        // Default to 'SSS' if not provided
        const hipdataCode = hipdata_code || 'SSS';

        // Build the WHERE clause for pttype
        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            // If specific pttypes are selected
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND pttype IN (${pttypeList})`;
        } else {
            // If no specific selection, use all pttypes for this hipdata_code
            pttypeCondition = `AND pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        if (type === 'postgresql') {
            // PostgreSQL
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 5000
            });

            await client.connect();

            const query = `
                SELECT COUNT(vn) as total
                FROM ovst
                WHERE vstdate BETWEEN $1 AND $2
                ${pttypeCondition}
            `;

            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();

            res.json({
                success: true,
                stats: {
                    total: parseInt(result.rows[0].total) || 0,
                    passed: 0,  // Placeholder - implement validation logic later
                    needfix: 0  // Placeholder - implement validation logic later
                }
            });
        } else {
            // MySQL
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 5000
            });

            const query = `
                SELECT COUNT(vn) as total
                FROM ovst
                WHERE vstdate BETWEEN ? AND ?
                ${pttypeCondition}
            `;

            const [rows] = await connection.execute(query, [dateFrom, dateTo]);
            await connection.end();

            res.json({
                success: true,
                stats: {
                    total: parseInt(rows[0].total) || 0,
                    passed: 0,  // Placeholder - implement validation logic later
                    needfix: 0  // Placeholder - implement validation logic later
                }
            });
        }

    } catch (error) {
        console.error('Query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 5. ดึงข้อมูล Billtran
app.post('/api/get-billtran', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;

        // Default to 'SSS' if not provided
        const hipdataCode = hipdata_code || 'SSS';

        // Build the WHERE clause for pttype
        let pttypeCondition = `AND vp.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND hipdata_code = '${hipdataCode}')`;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition += ` AND vp.pttype IN (${pttypeList})`;
        }

        if (type === 'postgresql') {
            // PostgreSQL
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 10000
            });

            await client.connect();

            const query = `
                SELECT
                    rd.debt_id, ov.vstdate, ov.vn, vp.auth_code AS authcode,
                    rd.debt_date_time AS dttran,
                    op.hospitalcode AS hcode,
                    rd.debt_id AS invno,
                    (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                    rc.rcpno AS billno, p.hn,
                    p.cid AS memberno,
                    (SELECT SUM(op2.sum_price) FROM opitemrece op2 WHERE op2.vn = ov.vn AND op2.paidst = '02') AS price,
                    rd.amount, rc.bill_amount AS paid,
                    rd.sss_approval_code AS vercode,
                    (CASE WHEN (rd.sss_approval_code IS NOT NULL AND rd.sss_approval_code <> '') THEN 'Y' ELSE 'N' END) AS check_vercode,
                    'A' AS tflag, p.cid AS pid,
                    CONCAT(p.pname, p.fname, ' ', p.lname) AS name,
                    vp.hospmain AS hmain,
                    put.pttype_upp_type_code AS payplan,
                    rd.total_amount AS claimamt, NULL AS otherpayplan, NULL AS otherpay
                FROM ovst ov
                LEFT JOIN vn_stat vn ON vn.vn = ov.vn
                LEFT JOIN visit_pttype vp ON vp.vn = ov.vn
                LEFT JOIN patient p ON p.hn = ov.hn
                LEFT JOIN rcpt_print rc ON rc.vn = ov.vn
                LEFT JOIN rcpt_debt rd ON rd.vn = ov.vn AND rd.total_amount > 0
                LEFT JOIN opdconfig op ON op.hospitalcode = op.hospitalcode
                LEFT JOIN pttype ptt ON ptt.pttype = vp.pttype AND ptt.hipdata_code = '${hipdataCode}'
                LEFT JOIN pttype_upp_type put ON put.pttype_upp_type_id = ptt.pttype_upp_type_id
                WHERE ov.vstdate BETWEEN $1 AND $2
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN $1 AND $2 AND opx2.paidst = '02')
                GROUP BY
                    rd.debt_id, vp.auth_code, vp.hospmain, vp.pttypeno,
                    rc.rcpno, rc.bill_amount, rd.sss_approval_code, rd.debt_date_time,
                    ov.vn, ov.vstdate,
                    rd.amount,
                    p.hn, p.cid,
                    op.hospitalcode, p.pname, p.fname, p.lname, put.pttype_upp_type_code
                ORDER BY ov.vn
            `;

            console.log(`[get-billtran PG] dateFrom=${dateFrom}, dateTo=${dateTo}, hipdataCode=${hipdataCode}, selectedPttypes=${JSON.stringify(selectedPttypes)}`);
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            console.log(`[get-billtran PG] rows returned: ${result.rows.length}`);

            const normDate = v => {
                if (v instanceof Date) {
                    const y = v.getFullYear();
                    const m = String(v.getMonth() + 1).padStart(2, '0');
                    const d = String(v.getDate()).padStart(2, '0');
                    return `${y}-${m}-${d}`;
                }
                return v;
            };
            const normalized = result.rows.map(r => { const o = {}; Object.keys(r).forEach(k => { o[k] = normDate(r[k]); }); return o; });

            res.json({
                success: true,
                data: normalized,
                count: normalized.length
            });
        } else {
            // MySQL
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 10000
            });

            const query = `
                SELECT
                    rd.debt_id, ov.vstdate, ov.vn, vp.auth_code AS authcode,
                    rd.debt_date_time AS dttran,
                    op.hospitalcode AS hcode,
                    rd.debt_id AS invno,
                    (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                    rc.rcpno AS billno, p.hn,
                    p.cid AS memberno,
                    (SELECT SUM(op2.sum_price) FROM opitemrece op2 WHERE op2.vn = ov.vn AND op2.paidst = '02') AS price,
                    rd.amount, rc.bill_amount AS paid,
                    rd.sss_approval_code AS vercode,
                    (CASE WHEN (rd.sss_approval_code IS NOT NULL AND rd.sss_approval_code <> '') THEN 'Y' ELSE 'N' END) AS check_vercode,
                    'A' AS tflag, p.cid AS pid,
                    CONCAT(p.pname, p.fname, ' ', p.lname) AS name,
                    vp.hospmain AS hmain,
                    put.pttype_upp_type_code AS payplan,
                    rd.total_amount AS claimamt, NULL AS otherpayplan, NULL AS otherpay
                FROM ovst ov
                LEFT JOIN vn_stat vn ON vn.vn = ov.vn
                LEFT JOIN visit_pttype vp ON vp.vn = ov.vn
                LEFT JOIN patient p ON p.hn = ov.hn
                LEFT JOIN rcpt_print rc ON rc.vn = ov.vn
                LEFT JOIN rcpt_debt rd ON rd.vn = ov.vn AND rd.total_amount > 0
                LEFT JOIN opdconfig op ON op.hospitalcode = op.hospitalcode
                LEFT JOIN pttype ptt ON ptt.pttype = vp.pttype AND ptt.hipdata_code = '${hipdataCode}'
                LEFT JOIN pttype_upp_type put ON put.pttype_upp_type_id = ptt.pttype_upp_type_id
                WHERE ov.vstdate BETWEEN ? AND ?
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ? AND ? AND opx2.paidst = '02')
                GROUP BY
                    rd.debt_id, vp.auth_code, vp.hospmain, vp.pttypeno,
                    rc.rcpno, rc.bill_amount, rd.sss_approval_code, rd.debt_date_time,
                    ov.vn, ov.vstdate,
                    rd.amount,
                    p.hn, p.cid,
                    op.hospitalcode, p.pname, p.fname, p.lname, put.pttype_upp_type_code
                ORDER BY ov.vn
            `;

            console.log(`[get-billtran MySQL] dateFrom=${dateFrom}, dateTo=${dateTo}, hipdataCode=${hipdataCode}, selectedPttypes=${JSON.stringify(selectedPttypes)}`);
            const [rows] = await connection.execute(query, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            console.log(`[get-billtran MySQL] rows returned: ${rows.length}`);

            const normDate = v => {
                if (v instanceof Date) {
                    const y = v.getFullYear();
                    const m = String(v.getMonth() + 1).padStart(2, '0');
                    const d = String(v.getDate()).padStart(2, '0');
                    return `${y}-${m}-${d}`;
                }
                return v;
            };
            const normalized = rows.map(r => { const o = {}; Object.keys(r).forEach(k => { o[k] = normDate(r[k]); }); return o; });

            res.json({
                success: true,
                data: normalized,
                count: normalized.length
            });
        }

    } catch (error) {
        console.error('Query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 4y. ดึงข้อมูล Billtran สำหรับ SSOP (VERCODE = p.cid, เพิ่ม check_hmain)
app.post('/api/get-ssop-billtran', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;

        // Default to 'SSS' if not provided
        const hipdataCode = hipdata_code || 'SSS';

        // Build the WHERE clause for pttype
        let pttypeCondition = `AND vp.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND hipdata_code = '${hipdataCode}')`;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition += ` AND vp.pttype IN (${pttypeList})`;
        }

        if (type === 'postgresql') {
            // PostgreSQL
            const client = new PgClient({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectionTimeoutMillis: 10000
            });

            await client.connect();

            const query = `
                SELECT
                    rd.debt_id, ov.vstdate, ov.vn, vp.auth_code AS authcode,
                    rd.debt_date_time AS dttran,
                    op.hospitalcode AS hcode,
                    rd.debt_id AS invno,
                    (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                    rc.rcpno AS billno, p.hn,
                    p.cid AS memberno,
                    (SELECT SUM(op2.sum_price) FROM opitemrece op2 WHERE op2.vn = ov.vn AND op2.paidst = '02') AS price,
                    rd.amount, rc.bill_amount AS paid,
                    p.cid AS vercode,
                    (CASE WHEN (p.cid IS NOT NULL AND p.cid <> '') THEN 'Y' ELSE 'N' END) AS check_vercode,
                    'A' AS tflag, p.cid AS pid,
                    CONCAT(p.pname, p.fname, ' ', p.lname) AS name,
                    vp.hospmain AS hmain,
                    (CASE WHEN (vp.hospmain IS NULL OR vp.hospmain = '') THEN 'N' ELSE 'Y' END) AS check_hmain,
                    put.pttype_upp_type_code AS payplan,
                    rd.total_amount AS claimamt, NULL AS otherpayplan, NULL AS otherpay
                FROM ovst ov
                LEFT JOIN vn_stat vn ON vn.vn = ov.vn
                LEFT JOIN visit_pttype vp ON vp.vn = ov.vn
                LEFT JOIN patient p ON p.hn = ov.hn
                LEFT JOIN rcpt_print rc ON rc.vn = ov.vn
                LEFT JOIN rcpt_debt rd ON rd.vn = ov.vn AND rd.total_amount > 0
                LEFT JOIN opdconfig op ON op.hospitalcode = op.hospitalcode
                LEFT JOIN pttype ptt ON ptt.pttype = vp.pttype AND ptt.hipdata_code = '${hipdataCode}'
                LEFT JOIN pttype_upp_type put ON put.pttype_upp_type_id = ptt.pttype_upp_type_id
                WHERE ov.vstdate BETWEEN $1 AND $2
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN $1 AND $2 AND opx2.paidst = '02')
                GROUP BY
                    rd.debt_id, vp.auth_code, vp.hospmain, vp.pttypeno,
                    rc.rcpno, rc.bill_amount, rd.sss_approval_code, rd.debt_date_time,
                    ov.vn, ov.vstdate,
                    rd.amount,
                    p.hn, p.cid,
                    op.hospitalcode, p.pname, p.fname, p.lname, put.pttype_upp_type_code
                ORDER BY ov.vn
            `;

            console.log(`[get-ssop-billtran PG] dateFrom=${dateFrom}, dateTo=${dateTo}, hipdataCode=${hipdataCode}, selectedPttypes=${JSON.stringify(selectedPttypes)}`);
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            console.log(`[get-ssop-billtran PG] rows returned: ${result.rows.length}`);

            const normDate = v => {
                if (v instanceof Date) {
                    const y = v.getFullYear();
                    const m = String(v.getMonth() + 1).padStart(2, '0');
                    const d = String(v.getDate()).padStart(2, '0');
                    return `${y}-${m}-${d}`;
                }
                return v;
            };
            const normalized = result.rows.map(r => { const o = {}; Object.keys(r).forEach(k => { o[k] = normDate(r[k]); }); return o; });

            res.json({
                success: true,
                data: normalized,
                count: normalized.length
            });
        } else {
            // MySQL
            const connection = await mysql.createConnection({
                host: host,
                port: port,
                user: user,
                password: password,
                database: database,
                connectTimeout: 10000
            });

            const query = `
                SELECT
                    rd.debt_id, ov.vstdate, ov.vn, vp.auth_code AS authcode,
                    rd.debt_date_time AS dttran,
                    op.hospitalcode AS hcode,
                    rd.debt_id AS invno,
                    (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                    rc.rcpno AS billno, p.hn,
                    p.cid AS memberno,
                    (SELECT SUM(op2.sum_price) FROM opitemrece op2 WHERE op2.vn = ov.vn AND op2.paidst = '02') AS price,
                    rd.amount, rc.bill_amount AS paid,
                    p.cid AS vercode,
                    (CASE WHEN (p.cid IS NOT NULL AND p.cid <> '') THEN 'Y' ELSE 'N' END) AS check_vercode,
                    'A' AS tflag, p.cid AS pid,
                    CONCAT(p.pname, p.fname, ' ', p.lname) AS name,
                    vp.hospmain AS hmain,
                    (CASE WHEN (vp.hospmain IS NULL OR vp.hospmain = '') THEN 'N' ELSE 'Y' END) AS check_hmain,
                    put.pttype_upp_type_code AS payplan,
                    rd.total_amount AS claimamt, NULL AS otherpayplan, NULL AS otherpay
                FROM ovst ov
                LEFT JOIN vn_stat vn ON vn.vn = ov.vn
                LEFT JOIN visit_pttype vp ON vp.vn = ov.vn
                LEFT JOIN patient p ON p.hn = ov.hn
                LEFT JOIN rcpt_print rc ON rc.vn = ov.vn
                LEFT JOIN rcpt_debt rd ON rd.vn = ov.vn AND rd.total_amount > 0
                LEFT JOIN opdconfig op ON op.hospitalcode = op.hospitalcode
                LEFT JOIN pttype ptt ON ptt.pttype = vp.pttype AND ptt.hipdata_code = '${hipdataCode}'
                LEFT JOIN pttype_upp_type put ON put.pttype_upp_type_id = ptt.pttype_upp_type_id
                WHERE ov.vstdate BETWEEN ? AND ?
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ? AND ? AND opx2.paidst = '02')
                GROUP BY
                    rd.debt_id, vp.auth_code, vp.hospmain, vp.pttypeno,
                    rc.rcpno, rc.bill_amount, rd.sss_approval_code, rd.debt_date_time,
                    ov.vn, ov.vstdate,
                    rd.amount,
                    p.hn, p.cid,
                    op.hospitalcode, p.pname, p.fname, p.lname, put.pttype_upp_type_code
                ORDER BY ov.vn
            `;

            console.log(`[get-ssop-billtran MySQL] dateFrom=${dateFrom}, dateTo=${dateTo}, hipdataCode=${hipdataCode}, selectedPttypes=${JSON.stringify(selectedPttypes)}`);
            const [rows] = await connection.execute(query, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            console.log(`[get-ssop-billtran MySQL] rows returned: ${rows.length}`);

            const normDate = v => {
                if (v instanceof Date) {
                    const y = v.getFullYear();
                    const m = String(v.getMonth() + 1).padStart(2, '0');
                    const d = String(v.getDate()).padStart(2, '0');
                    return `${y}-${m}-${d}`;
                }
                return v;
            };
            const normalized = rows.map(r => { const o = {}; Object.keys(r).forEach(k => { o[k] = normDate(r[k]); }); return o; });

            res.json({
                success: true,
                data: normalized,
                count: normalized.length
            });
        }

    } catch (error) {
        console.error('SSOP Billtran query error:', error);
        res.json({
            success: false,
            error: error.message
        });
    }
});

// 5b-2. อัพเดท visit_pttype.hospmain สำหรับ SSOP Billtran
app.post('/api/update-ssop-billtran-hmain', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vn, hmain } = req.body;
        if (!vn) return res.json({ success: false, error: 'vn is required' });

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(
                `UPDATE visit_pttype SET hospmain = $1 WHERE vn = $2`,
                [hmain || null, vn]
            );
            await client.end();
        } else {
            const conn = await mysql.createConnection({ host, port: parseInt(port), user, password, database, connectTimeout: 10000 });
            await conn.execute(
                `UPDATE visit_pttype SET hospmain = ? WHERE vn = ?`,
                [hmain || null, vn]
            );
            await conn.end();
        }
        console.log(`[update-ssop-billtran-hmain] vn=${vn} hospmain=${hmain}`);
        res.json({ success: true });
    } catch (error) {
        console.error('update-ssop-billtran-hmain error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 5b-3. SSOP — ป้องกัน T32 / T33 / T45
// ----------------------------------------------------------------------------
// วิสิตสิทธิประกันสังคมที่ออกใบแจ้งหนี้ใน rcpt_debt ไปแล้ว
// แต่ยังมีรายการใน opitemrece ที่ finance_number ว่างอยู่
// ยอดในใบแจ้งหนี้จึงไม่ตรงกับรายการค่าใช้จ่ายจริง เป็นเหตุให้ติด T32 / T33 / T45 ตอนส่งเบิก
//
// คอลัมน์ "รายการเลขว่าง (paidst 02)" กับ "ยอดเงินรายการเลขว่าง" นับฐานเดียวกันคือ paidst 02
// จึงสอดคล้องกันเสมอ (ไม่มีรายการเบิกได้ค้าง = ยอดเป็น 0) และเท่ากับยอดที่จะบวกเข้าใบแจ้งหนี้
// วิสิตที่สองช่องนี้เป็น 0 ทั้งคู่จะไม่ถูกดึงมาแสดง เพราะไม่กระทบยอดเบิก
//
// finance_number เก็บเป็นตัวเลขในบางรุ่นและเป็นตัวอักษรในบางรุ่น
// จึงแปลงเป็นข้อความก่อนเทียบ แล้วนับทั้ง ค่าว่าง และ 0 ว่ายังไม่มีเลข
app.post('/api/get-ssop-nofinance', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, hipdata_code } = req.body;
        const isPg = type === 'postgresql';
        const hipdataCode = hipdata_code || 'SSS';

        // ข้อความที่ถือว่า "ยังไม่มีเลขการเงิน"
        const noFin = (alias) => isPg
            ? `COALESCE(CAST(${alias}.finance_number AS TEXT), '') IN ('', '0')`
            : `COALESCE(CAST(${alias}.finance_number AS CHAR), '') IN ('', '0')`;

        const nameExpr = `CONCAT(p.pname, p.fname, ' ', p.lname)`;
        const P = (n) => isPg ? ('$' + n) : '?';

        const query = `
            SELECT
                ov.vstdate                                   AS "วันที่รับบริการ",
                ov.vsttime                                   AS "เวลารับบริการ",
                ov.hn                                        AS "HN",
                ov.vn                                        AS "VN",
                ${nameExpr}                                  AS "ชื่อ-นามสกุล",
                p.cid                                        AS "เลขบัตรประชาชน",
                (SELECT vp1.pttype FROM visit_pttype vp1
                     WHERE vp1.vn = ov.vn
                         AND vp1.pttype IN (SELECT pt1.pttype FROM pttype pt1 WHERE pt1.hipdata_code = '${hipdataCode}')
                     ORDER BY vp1.pttype LIMIT 1)                                AS "รหัสสิทธิ",
                (SELECT ptn.name FROM pttype ptn WHERE ptn.pttype = (SELECT vp1.pttype FROM visit_pttype vp1
                     WHERE vp1.vn = ov.vn
                         AND vp1.pttype IN (SELECT pt1.pttype FROM pttype pt1 WHERE pt1.hipdata_code = '${hipdataCode}')
                     ORDER BY vp1.pttype LIMIT 1))
                                                             AS "ชื่อสิทธิ",
                -- ตัวเลขที่ต้องเห็นก่อน: มีกี่รายการที่เลขการเงินยังว่าง คิดเป็นเงินเท่าไร
                (SELECT COUNT(*) FROM opitemrece ob
                  WHERE ob.vn = ov.vn AND ${noFin('ob')})    AS "รายการเลขการเงินว่าง",
                (SELECT COUNT(*) FROM opitemrece oc
                  WHERE oc.vn = ov.vn AND oc.paidst = '02'
                    AND ${noFin('oc')})                      AS "รายการเลขว่าง (paidst 02)",
                -- นับเฉพาะ paidst 02 ให้ตรงกับตัวนับข้างบน และตรงกับยอดที่ปุ่มอัพเดทจะบวกเข้าใบแจ้งหนี้
                (SELECT COALESCE(SUM(od.sum_price), 0) FROM opitemrece od
                  WHERE od.vn = ov.vn AND od.paidst = '02'
                    AND ${noFin('od')})                      AS "ยอดเงินรายการเลขว่าง",
                (SELECT COUNT(*) FROM opitemrece oa
                  WHERE oa.vn = ov.vn)                       AS "รายการทั้งหมด",
                -- รายละเอียดใบแจ้งหนี้ที่ออกไปแล้ว ไว้เทียบยอด
                rd.debt_id                                   AS "เลขที่ใบแจ้งหนี้",
                rd.debt_date                                 AS "วันที่แจ้งหนี้",
                rd.finance_number                            AS "finance_number ในใบแจ้งหนี้",
                rd.total_amount                              AS "ยอดในใบแจ้งหนี้"
            FROM ovst ov
            LEFT  JOIN patient p       ON p.hn = ov.hn
            -- ใบแจ้งหนี้ล่าสุดที่ยังไม่ถูกยกเลิกของวิสิตนั้น
            -- (บางวิสิตมีหลายใบจากการยกเลิกแล้วออกใหม่ ใบที่ยกเลิกแล้วยอดจะเป็น 0 จึงไม่นับ)
            INNER JOIN rcpt_debt rd ON rd.debt_id = (
                SELECT MAX(rd2.debt_id) FROM rcpt_debt rd2
                WHERE rd2.vn = ov.vn AND rd2.total_amount > 0
            )
            WHERE ov.vstdate BETWEEN ${P(1)} AND ${P(2)}
                -- สิทธิประกันสังคม (หนึ่งวิสิตอาจมีหลายแถวใน visit_pttype จึงใช้ EXISTS)
                AND EXISTS (
                    SELECT 1 FROM visit_pttype vpx
                    WHERE vpx.vn = ov.vn
                        AND vpx.pttype IN (
                            SELECT pt2.pttype FROM pttype pt2 WHERE pt2.hipdata_code = '${hipdataCode}'
                        )
                )
                -- ต้องมีรายการเบิกได้ (paidst 02) ที่เลขการเงินยังว่างอยู่ อย่างน้อยหนึ่งรายการ
                -- วิสิตที่รายการค้างเป็นรายการชำระเองล้วน ทั้งจำนวนและยอดเงินจะเป็น 0
                -- ไม่กระทบยอดเบิกและไม่ทำให้ติด T32/T33/T45 จึงไม่ต้องเอามาแสดง
                AND EXISTS (
                    SELECT 1 FROM opitemrece oe
                    WHERE oe.vn = ov.vn AND oe.paidst = '02' AND ${noFin('oe')}
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        let rows = [];
        if (isPg) {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 30000 });
            await client.connect();
            const r = await client.query(query, [dateFrom, dateTo]);
            rows = r.rows;
            await client.end();
        } else {
            const conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await conn.execute(query, [dateFrom, dateTo]);
            rows = r;
            await conn.end();
        }

        // วันที่/เวลาให้ออกมาเป็นข้อความสั้น ๆ เหมือนเมนูอื่น
        const data = rows.map(r => {
            const o = {};
            Object.keys(r).forEach(k => {
                if (k.indexOf('วันที่') === 0) o[k] = fsDateOnly(r[k]);
                else if (k.indexOf('เวลา') === 0) o[k] = fsTimeOnly(r[k]);
                else o[k] = r[k];
            });
            return o;
        });

        console.log(`[get-ssop-nofinance] ${dateFrom} - ${dateTo} พบ ${data.length} วิสิต`);
        res.json({ success: true, data, count: data.length, hipdataCode });
    } catch (error) {
        console.error('get-ssop-nofinance error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 5b-4. SSOP — จัดการข้อมูลป้องกัน T32 / T33 / T45
// ----------------------------------------------------------------------------
// เติมเลขการเงินให้รายการที่ค้าง แล้วปรับยอดในใบแจ้งหนี้ให้ตรงกัน ทำตามลำดับนี้
//   1. หาเลขการเงินของวิสิต — เอาจากใบแจ้งหนี้ล่าสุดใน rcpt_debt
//      ถ้าใบแจ้งหนี้ไม่มีเลข ใช้เลขจากรายการอื่นในวิสิตเดียวกันที่มีเลขอยู่แล้ว
//   2. ใส่เลขนั้นให้ทุกรายการใน opitemrece ของวิสิตที่ยังไม่มีเลข (ใช้เลขเดียวกันทั้งวิสิต)
//   3. บวกยอดเข้า rcpt_debt.amount และ total_amount
//   4. บวกยอดเข้า rcpt_debt_detail.amount และ total_amount แยกตาม income
//      กลุ่ม income ที่ยังไม่มีแถวในใบ จะเพิ่มแถวใหม่ให้
//
// ยอดที่บวกนับเฉพาะรายการ paidst = '02' (รายการที่เบิกได้) ให้ตรงกับวิธีที่โปรแกรมนี้
// สร้างใบแจ้งหนี้ไว้แต่แรก — rcpt_debt และ rcpt_debt_detail เก็บยอดของ paidst 02 เท่านั้น
// ดังนั้นวิสิตที่รายการค้างเป็นรายการชำระเอง ยอดที่บวกจะเป็น 0 (ได้แค่เติมเลขการเงินให้)
//
// ทำทีละวิสิตใน transaction เดียว ถ้าพังกลางทางจะไม่ทิ้งยอดค้างครึ่ง ๆ กลาง ๆ
app.post('/api/fix-ssop-nofinance', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันชนกับคำขอเขียนอื่น
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? ('$' + n) : '?';
        // ข้อความที่ถือว่า "ยังไม่มีเลขการเงิน" — บางรุ่นเก็บเป็นตัวเลข บางรุ่นเป็นตัวอักษร
        const noFin = (a) => isPg
            ? `COALESCE(CAST(${a}.finance_number AS TEXT), '') IN ('', '0')`
            : `COALESCE(CAST(${a}.finance_number AS CHAR), '') IN ('', '0')`;

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };
        const begin    = () => q(isPg ? 'BEGIN' : 'START TRANSACTION');
        const commit   = () => q('COMMIT');
        const rollback = () => q('ROLLBACK');
        const num = (v) => Number(v || 0);

        let done = 0, skipped = 0, failed = 0;
        let totalItems = 0, totalAmount = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = {
                    vn: vn, financeNumber: null, items: 0, amount: 0,
                    incomes: [], debtDetailUpdated: 0, debtDetailInserted: 0,
                    skip: null, error: null
                };
                try {
                    await begin();

                    // ---- 1. เลขการเงินของวิสิตนี้ ----
                    const debt = await q(
                        `SELECT debt_id, finance_number FROM rcpt_debt
                         WHERE vn = ${P(1)} ORDER BY debt_id DESC`, [vn]);
                    if (!debt.length) {
                        await rollback();
                        detail.skip = 'วิสิตนี้ยังไม่มีใบแจ้งหนี้ใน rcpt_debt';
                        skipped++; results.push(detail); continue;
                    }
                    const debtId = debt[0].debt_id;
                    let fin = String(debt[0].finance_number || '').trim();

                    if (fin === '' || fin === '0') {
                        // ใบแจ้งหนี้ไม่มีเลข ลองเอาจากรายการอื่นในวิสิตเดียวกัน
                        const sib = await q(
                            `SELECT finance_number FROM opitemrece
                             WHERE vn = ${P(1)} AND NOT (${noFin('opitemrece')})`, [vn]);
                        fin = sib.length ? String(sib[0].finance_number || '').trim() : '';
                    }
                    if (fin === '' || fin === '0') {
                        await rollback();
                        detail.skip = 'ไม่พบเลขการเงินของวิสิตนี้ทั้งในใบแจ้งหนี้และในรายการค่าใช้จ่าย';
                        skipped++; results.push(detail); continue;
                    }
                    detail.financeNumber = fin;

                    // ---- เก็บยอดของรายการที่ยังไม่มีเลข ก่อนจะไปเติมเลขให้ ----
                    // แยกตาม income เพราะ rcpt_debt_detail เก็บยอดแยกตาม income
                    // นับเฉพาะ paidst 02 ให้ตรงกับยอดที่เก็บในใบแจ้งหนี้
                    const groups = await q(
                        `SELECT income, SUM(sum_price) AS add_amount, COUNT(*) AS cnt
                         FROM opitemrece
                         WHERE vn = ${P(1)} AND ${noFin('opitemrece')} AND paidst = '02'
                         GROUP BY income`, [vn]);

                    const allEmpty = await q(
                        `SELECT COUNT(*) AS cnt FROM opitemrece
                         WHERE vn = ${P(1)} AND ${noFin('opitemrece')}`, [vn]);
                    const emptyCount = num(allEmpty[0] && (allEmpty[0].cnt !== undefined ? allEmpty[0].cnt : allEmpty[0].CNT));

                    if (!emptyCount) {
                        await rollback();
                        detail.skip = 'ทุกรายการมีเลขการเงินครบแล้ว';
                        skipped++; results.push(detail); continue;
                    }

                    // ---- 2. เติมเลขการเงินให้รายการที่ค้าง ----
                    if (isPg) {
                        await conn.query(
                            `UPDATE opitemrece SET finance_number = $2
                             WHERE vn = $1 AND ${noFin('opitemrece')}`, [vn, fin]);
                    } else {
                        await conn.execute(
                            `UPDATE opitemrece SET finance_number = ?
                             WHERE vn = ? AND ${noFin('opitemrece')}`, [fin, vn]);
                    }
                    detail.items = emptyCount;
                    totalItems += emptyCount;

                    // ยอดที่ต้องบวกเข้าใบแจ้งหนี้ — ไม่มีรายการเบิกได้ค้างเลยก็เป็น 0
                    const addTotal = groups.reduce((a, g) => a + num(g.add_amount !== undefined ? g.add_amount : g.ADD_AMOUNT), 0);
                    detail.amount = addTotal;
                    totalAmount += addTotal;

                    if (addTotal > 0) {
                        // ---- 3. ยอดรวมในใบแจ้งหนี้ ----
                        // MySQL ใช้ ? แบบนับตำแหน่ง ลำดับพารามิเตอร์จึงต่างจาก PostgreSQL
                        await q(
                            isPg
                                ? `UPDATE rcpt_debt
                                   SET amount = COALESCE(amount, 0) + $2,
                                       total_amount = COALESCE(total_amount, 0) + $2
                                   WHERE debt_id = $1`
                                : `UPDATE rcpt_debt
                                   SET amount = COALESCE(amount, 0) + ?,
                                       total_amount = COALESCE(total_amount, 0) + ?
                                   WHERE debt_id = ?`,
                            isPg ? [debtId, addTotal] : [addTotal, addTotal, debtId]);

                        // ---- 4. ยอดแยกตาม income ----
                        for (const g of groups) {
                            const income = g.income !== undefined ? g.income : g.INCOME;
                            const amt = num(g.add_amount !== undefined ? g.add_amount : g.ADD_AMOUNT);
                            if (!amt) continue;

                            const hit = await q(
                                `SELECT 1 AS x FROM rcpt_debt_detail
                                 WHERE debt_id = ${P(1)} AND income = ${P(2)}`, [debtId, income]);

                            if (hit.length) {
                                await q(
                                    isPg
                                        ? `UPDATE rcpt_debt_detail
                                           SET amount = COALESCE(amount, 0) + $3,
                                               total_amount = COALESCE(total_amount, 0) + $3
                                           WHERE debt_id = $1 AND income = $2`
                                        : `UPDATE rcpt_debt_detail
                                           SET amount = COALESCE(amount, 0) + ?,
                                               total_amount = COALESCE(total_amount, 0) + ?
                                           WHERE debt_id = ? AND income = ?`,
                                    isPg ? [debtId, income, amt] : [amt, amt, debtId, income]);
                                detail.debtDetailUpdated++;
                            } else {
                                // กลุ่ม income นี้ยังไม่เคยมีในใบ เพิ่มแถวใหม่
                                await q(
                                    isPg
                                        ? `INSERT INTO rcpt_debt_detail (debt_id, income, amount, discount, total_amount, special_discount)
                                           VALUES ($1, $2, $3, 0, $3, 0)`
                                        : `INSERT INTO rcpt_debt_detail (debt_id, income, amount, discount, total_amount, special_discount)
                                           VALUES (?, ?, ?, 0, ?, 0)`,
                                    isPg ? [debtId, income, amt] : [debtId, income, amt, amt]);
                                detail.debtDetailInserted++;
                            }
                            detail.incomes.push({ income: income, amount: amt });
                        }
                    }

                    await commit();
                    done++;
                } catch (e) {
                    try { await rollback(); } catch (_) {}
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({
            success: true,
            done, skipped, failed, totalItems, totalAmount, errors, results
        });
    } catch (error) {
        console.error('fix-ssop-nofinance error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// 5b-5. ป้องกัน S40 (หน้า SSOP) และ S40 / T52 (หน้า CSOP)
// ใช้ตัวเดียวกัน ต่างกันที่ hipdata_code ที่ส่งมา (SSS หรือ OFC)
// ----------------------------------------------------------------------------
// วิสิตสิทธิประกันสังคมที่ยังไม่มีผลวินิจฉัยโรค คือไม่มีแถวใน ovstdiag ที่ icd10
// ขึ้นต้นด้วยตัวอักษรเลย (แถวที่เป็นตัวเลขล้วนคือ ICD9 ไม่นับเป็นวินิจฉัยโรค)
// ระบบจะไปหาวินิจฉัยหลัก (diagtype = '1') ครั้งสุดท้ายที่คนไข้คนนั้นเคยมารับบริการ
// มาแสดงไว้ให้ ผู้ใช้เลือกได้ว่าจะกดอัพเดทลงวิสิตนี้ หรือจะ export ให้เวชสถิติลงเอง
const S40_DIAGTYPE = '1';           // วินิจฉัยหลัก

app.post('/api/get-ssop-nodiag', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, hipdata_code } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? ('$' + n) : '?';
        const hipdataCode = hipdata_code || 'SSS';

        // "เป็นวินิจฉัยโรค" = รหัสขึ้นต้นด้วยตัวอักษร
        const isDx = (a) => isPg ? `${a}.icd10 ~ '^[A-Za-z]'` : `${a}.icd10 REGEXP '^[A-Za-z]'`;

        // ชื่อโรคมีในตาราง icd101 ของ HOSxP แต่บางฐานอาจไม่มี จึงเช็คก่อน
        const hasIcdName = await fsHasColumn(cfg, 'icd101', 'name');

        // วินิจฉัยหลักครั้งสุดท้ายก่อนหน้าวิสิตนี้ ของคนไข้คนเดียวกัน
        // เรียงด้วย วันที่ > เวลา > id เพื่อให้ได้แถวเดิมทุกครั้งที่ถาม
        const lastDx = (col) => `(
                    SELECT ${col} FROM ovstdiag dx
                    JOIN ovst o2 ON o2.vn = dx.vn
                    WHERE o2.hn = ov.hn AND dx.diagtype = '${S40_DIAGTYPE}' AND dx.vn <> ov.vn
                        AND ${isDx('dx')}
                        AND (o2.vstdate < ov.vstdate
                             OR (o2.vstdate = ov.vstdate AND o2.vsttime < ov.vsttime))
                    ORDER BY o2.vstdate DESC, o2.vsttime DESC, dx.ovst_diag_id DESC
                    LIMIT 1)`;

        const nameExpr = hasIcdName
            ? `(SELECT ic.name FROM icd101 ic WHERE ic.code = ${lastDx('dx.icd10')})`
            : `NULL`;

        // ชื่อแพทย์ผู้วินิจฉัยเดิม — คนเดียวกับที่จะถูกลงชื่อในแถวที่ insert
        const hasDoctorName = await fsHasColumn(cfg, 'doctor', 'name');
        const docNameExpr = hasDoctorName
            ? `(SELECT dc.name FROM doctor dc WHERE dc.code = ${lastDx('dx.doctor')})`
            : `NULL`;

        // รหัสที่มีอยู่ในวิสิต (ปกติจะเป็น ICD9 ตัวเลขล้วน) ไว้ดูว่าไม่ได้ว่างเปล่าไปเสียทีเดียว
        const inVisitAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);

        const sql = `
            SELECT
                ov.vstdate                                   AS "วันที่รับบริการ",
                ov.vsttime                                   AS "เวลารับบริการ",
                ov.hn                                        AS "HN",
                ov.vn                                        AS "VN",
                CONCAT(p.pname, p.fname, ' ', p.lname)       AS "ชื่อ-นามสกุล",
                p.cid                                        AS "เลขบัตรประชาชน",
                (SELECT vp1.pttype FROM visit_pttype vp1
                     WHERE vp1.vn = ov.vn
                         AND vp1.pttype IN (SELECT pt1.pttype FROM pttype pt1 WHERE pt1.hipdata_code = '${hipdataCode}')
                     ORDER BY vp1.pttype LIMIT 1)                                AS "รหัสสิทธิ",
                (SELECT ptn.name FROM pttype ptn WHERE ptn.pttype = (SELECT vp1.pttype FROM visit_pttype vp1
                     WHERE vp1.vn = ov.vn
                         AND vp1.pttype IN (SELECT pt1.pttype FROM pttype pt1 WHERE pt1.hipdata_code = '${hipdataCode}')
                     ORDER BY vp1.pttype LIMIT 1))
                                                             AS "ชื่อสิทธิ",
                ${lastDx('dx.icd10')}                        AS "วินิจฉัยเดิม",
                ${nameExpr}                                  AS "ชื่อโรค",
                ${lastDx('dx.doctor')}                       AS "รหัสแพทย์เดิม",
                ${docNameExpr}                               AS "แพทย์ผู้วินิจฉัยเดิม",
                ${lastDx('o2.vstdate')}                      AS "วันที่วินิจฉัยเดิม",
                ${lastDx('dx.vn')}                           AS "VN ที่วินิจฉัยเดิม",
                ${inVisitAgg}                                AS "รหัสที่มีในวิสิต"
            FROM ovst ov
            LEFT  JOIN patient p       ON p.hn = ov.hn
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- สิทธิประกันสังคม (หนึ่งวิสิตอาจมีหลายแถวใน visit_pttype จึงใช้ EXISTS)
                AND EXISTS (
                    SELECT 1 FROM visit_pttype vpx
                    WHERE vpx.vn = ov.vn
                        AND vpx.pttype IN (
                            SELECT pt2.pttype FROM pttype pt2 WHERE pt2.hipdata_code = '${hipdataCode}'
                        )
                )
                -- ยังไม่มีผลวินิจฉัยโรคในวิสิตนี้
                AND NOT EXISTS (
                    SELECT 1 FROM ovstdiag dn
                    WHERE dn.vn = ov.vn AND ${isDx('dn')}
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));

        const rows = raw.map(r => {
            const old = String(r['วินิจฉัยเดิม'] || '').trim();
            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': old ? 'มีวินิจฉัยเดิมให้อัพเดท' : 'ไม่พบวินิจฉัยเดิม',
                'วินิจฉัยเดิม': old || '-',
                'ชื่อโรค': r['ชื่อโรค'] || '',
                'แพทย์ผู้วินิจฉัยเดิม': [r['รหัสแพทย์เดิม'], r['แพทย์ผู้วินิจฉัยเดิม']]
                    .filter(function (x) { return x !== null && x !== undefined && String(x).trim() !== ''; })
                    .join(' · ') || '-',
                'วันที่วินิจฉัยเดิม': fsDateOnly(r['วันที่วินิจฉัยเดิม']),
                'VN ที่วินิจฉัยเดิม': r['VN ที่วินิจฉัยเดิม'] || '-',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'รหัสที่มีในวิสิต': r['รหัสที่มีในวิสิต'] || '-'
            };
            // ไม่พบวินิจฉัยเดิม = Tools อัพเดทให้ไม่ได้ ต้องให้เวชสถิติลงเอง
            o['_bad'] = old ? [] : ['สถานะ', 'วินิจฉัยเดิม'];
            return o;
        });

        const canFix = rows.filter(r => r['สถานะ'] === 'มีวินิจฉัยเดิมให้อัพเดท').length;

        console.log(`[get-ssop-nodiag] ${dateFrom} - ${dateTo} พบ ${rows.length} วิสิต · อัพเดทได้ ${canFix}`);
        res.json({
            success: true, data: rows, count: rows.length,
            canFix, noOldDx: rows.length - canFix, hasIcdName
        });
    } catch (error) {
        console.error('get-ssop-nodiag error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// ป้องกัน S40 — อัพเดทวินิจฉัยเดิมลงวิสิตที่เลือก
// ----------------------------------------------------------------------------
// หาวินิจฉัยเดิมใหม่ฝั่ง server ทุกครั้ง ไม่เชื่อค่าที่หน้าเว็บส่งมา
// ข้ามวิสิตที่มีวินิจฉัยแล้ว และวิสิตที่ไม่มีวินิจฉัยเดิมให้ยก
// ============================================================================
app.post('/api/fix-ssop-nodiag', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันชนกับคำขอเขียนอื่น
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? ('$' + n) : '?';
        const isDx = (a) => isPg ? `${a}.icd10 ~ '^[A-Za-z]'` : `${a}.icd10 REGEXP '^[A-Za-z]'`;

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, icd10: null, fromVn: null, skip: null, error: null };
                try {
                    const ov = await q(
                        `SELECT vn, hn, vstdate, vsttime, doctor FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.skip = 'ไม่พบวิสิตนี้'; skipped++; results.push(detail); continue; }
                    const v = ov[0];

                    // มีวินิจฉัยแล้วก็ไม่ต้องทำอะไร
                    const has = await q(
                        `SELECT 1 AS x FROM ovstdiag dn WHERE dn.vn = ${P(1)} AND ${isDx('dn')}`, [vn]);
                    if (has.length) { detail.skip = 'วิสิตนี้มีผลวินิจฉัยแล้ว'; skipped++; results.push(detail); continue; }

                    // วินิจฉัยหลักครั้งสุดท้ายก่อนหน้าวิสิตนี้
                    const prev = await q(
                        `SELECT dx.icd10, dx.vn AS from_vn, o2.vstdate AS from_date, dx.doctor AS from_doctor
                         FROM ovstdiag dx
                         JOIN ovst o2 ON o2.vn = dx.vn
                         WHERE o2.hn = ${P(2)} AND dx.diagtype = '${S40_DIAGTYPE}' AND dx.vn <> ${P(1)}
                             AND ${isDx('dx')}
                             AND (o2.vstdate < ${P(3)}
                                  OR (o2.vstdate = ${P(3)} AND o2.vsttime < ${P(4)}))
                         ORDER BY o2.vstdate DESC, o2.vsttime DESC, dx.ovst_diag_id DESC
                         LIMIT 1`,
                        isPg ? [vn, v.hn, v.vstdate, v.vsttime]
                             : [v.hn, vn, v.vstdate, v.vstdate, v.vsttime]);

                    if (!prev.length) {
                        detail.skip = 'ไม่พบวินิจฉัยเดิมของคนไข้รายนี้ ต้องให้เวชสถิติลงข้อมูลเอง';
                        skipped++; results.push(detail); continue;
                    }

                    const code = String(prev[0].icd10).trim();
                    detail.icd10 = code;
                    detail.fromVn = prev[0].from_vn;
                    // ลงชื่อแพทย์ผู้วินิจฉัยเดิม ไม่มีค่อยใช้แพทย์ของวิสิตนี้แทน
                    const dxDoctor = String(prev[0].from_doctor || '').trim() || v.doctor;
                    detail.doctor = dxDoctor;

                    if (isPg) {
                        const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                        await q(
                            `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                             VALUES ($1,$2,$3,$4,$5,$6,'${S40_DIAGTYPE}',$7,$8,NOW())`,
                            [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, dxDoctor, v.doctor]);
                    } else {
                        await q(
                            `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                             VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'${S40_DIAGTYPE}',?,?,NOW())`,
                            [v.vn, code, v.hn, v.vstdate, v.vsttime, dxDoctor, v.doctor]);
                    }
                    added++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added, skipped, failed, errors, results });
    } catch (error) {
        console.error('fix-ssop-nodiag error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// 5c. ดึงรายการค่าใช้จ่าย opitemrece สำหรับ VN
app.post('/api/get-vn-expenses', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vn } = req.body;
        const isPg = type === 'postgresql';
        let rows = [];
        const pgQuery = `
            SELECT op.icode, CONCAT(s.name,' ',s.strength) AS items, op.qty,
                (CASE WHEN n.unit IS NULL THEN s.units ELSE n.unit END) AS unit, op.sum_price
            FROM opitemrece op
            LEFT JOIN s_drugitems s ON s.icode = op.icode
            LEFT JOIN nondrugitems n ON n.icode = op.icode AND op.income NOT IN ('03','04','17')
            WHERE op.vn = $1
        `;
        const myQuery = `
            SELECT op.icode, CONCAT(s.name,' ',s.strength) AS items, op.qty,
                (CASE WHEN n.unit IS NULL THEN s.units ELSE n.unit END) AS unit, op.sum_price
            FROM opitemrece op
            LEFT JOIN s_drugitems s ON s.icode = op.icode
            LEFT JOIN nondrugitems n ON n.icode = op.icode AND op.income NOT IN ('03','04','17')
            WHERE op.vn = ?
        `;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(pgQuery, [vn]);
            await client.end();
            rows = r.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(myQuery, [vn]);
            await connection.end();
            rows = r;
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('get-vn-expenses error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 5d. ออกใบแจ้งหนี้ (8 steps in transaction)
app.post('/api/create-rcpt-debt', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vn, vercode } = req.body;
        if (type !== 'postgresql') {
            return res.json({ success: false, error: 'รองรับเฉพาะ PostgreSQL สำหรับการออกใบแจ้งหนี้' });
        }
        const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
        await client.connect();
        await client.query('BEGIN');
        try {
            // Step 1: opd_opi_fn_tr_list
            await client.query(`
                INSERT INTO opd_opi_fn_tr_list(opd_opi_fn_tr_list_id, opd_opi_fn_tr_date, opd_opi_fn_tr_time, vn, transfer_amount, opd_opi_fn_tr_staff)
                SELECT get_serialnumber('opd_opi_fn_tr_list_id'),o.vstdate,o.vsttime,o.vn,v.uc_money,o.staff
                FROM vn_stat v,ovst o
                WHERE v.vn=o.vn AND o.vn=$1
            `, [vn]);
            console.log(`[create-rcpt-debt] Step 1 done`);

            // ดึง opd_opi_fn_tr_list_id ใหม่ เพื่อใช้ใน Step 2-4 โดยตรง (หลีกเลี่ยง record เก่า)
            const newTrListResult = await client.query(
                `SELECT opd_opi_fn_tr_list_id FROM opd_opi_fn_tr_list WHERE vn=$1 ORDER BY opd_opi_fn_tr_list_id DESC LIMIT 1`, [vn]
            );
            const newTrListId = newTrListResult.rows[0]?.opd_opi_fn_tr_list_id;
            if (!newTrListId) throw new Error('ไม่พบ opd_opi_fn_tr_list_id หลัง Step 1');
            console.log(`[create-rcpt-debt] new tr_list_id=${newTrListId}`);

            // Step 2: opd_opi_hos_guid_transfer — one row per opitemrece item using real hos_guid
            // HOSxP cancel: SELECT opi_guid WHERE opd_opi_fn_tr_list_id=X → UPDATE opitemrece SET finance_number=NULL WHERE hos_guid=opi_guid
            // Delete stale entries first so INSERT doesn't conflict (VN may have been invoiced before)
            await client.query(`
                DELETE FROM opd_opi_hos_guid_transfer
                WHERE hos_guid IN (SELECT hos_guid FROM opitemrece WHERE vn = $1)
            `, [vn]);
            // ผูกเฉพาะรายการที่ต้องส่งเบิก (paidst = 02) เข้ากับใบแจ้งหนี้ใบนี้
            // รายการ paidst อื่นเป็นเงินสด/ลูกหนี้อื่น ไม่ควรถูกกวาดเข้าใบเดียวกัน
            await client.query(`
                INSERT INTO opd_opi_hos_guid_transfer(opi_guid, hos_guid, vn, opd_opi_fn_tr_list_id)
                SELECT oi.hos_guid, oi.hos_guid, oi.vn, $2
                FROM opitemrece oi
                WHERE oi.vn = $1 AND oi.paidst = '02'
            `, [vn, newTrListId]);
            console.log(`[create-rcpt-debt] Step 2 done`);

            // Step 3: opd_opi_fn_tr_detail
            await client.query(`
                INSERT INTO opd_opi_fn_tr_detail(opd_opi_fn_tr_detail_id, opd_opi_fn_tr_list_id, income, pttype, amount_paidst_01, amount_paidst_02, amount_paidst_03, total_amount, amount_paidst_04, process_order, amount_paidst_04a, amount_paidst_04b)
                SELECT get_serialnumber('opd_opi_fn_tr_detail_id'),$2,op.income,op.pttype,
                    SUM(CASE WHEN op.paidst='01' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='03' THEN op.sum_price ELSE 0 END),
                    SUM(op.sum_price),'0','1000','0','0'
                FROM opitemrece op
                WHERE op.vn=$1 AND op.paidst = '02'
                GROUP BY op.income,op.pttype
            `, [vn, newTrListId]);
            console.log(`[create-rcpt-debt] Step 3 done`);

            // Step 4: opd_opi_finance_summary
            await client.query(`
                INSERT INTO opd_opi_finance_summary(opd_opi_finance_summary_id, vn, income, total_paidst_01, total_paidst_02, total_paidst_03, total_paidst_04, total_amount, clear_amount, balance_amount, total_balance_01, total_balance_02, total_balance_03, total_balance_04, pttype, status_ok, total_paidst_04a, total_paidst_04b, total_balance_04a, total_amount_a)
                SELECT get_serialnumber('opd_opi_finance_summary_id'),op.vn,op.income,
                    SUM(CASE WHEN op.paidst='01' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='03' THEN op.sum_price ELSE 0 END),'0',SUM(op.sum_price),'0',SUM(op.sum_price),
                    SUM(CASE WHEN op.paidst='01' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='03' THEN op.sum_price ELSE 0 END),
                    '0',op.pttype,'N','0','0',
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END)
                FROM opitemrece op
                WHERE op.vn=$1
                GROUP BY op.pttype,op.vn,op.income
            `, [vn]);
            console.log(`[create-rcpt-debt] Step 4 done`);

            // Step 5: opd_opi_fn_cr_list
            await client.query(`
                INSERT INTO opd_opi_fn_cr_list(opd_opi_fn_cr_list_id, vn, pttype, opd_opi_fn_cr_date, opd_opi_fn_cr_time, opd_opi_fn_cr_staff, clear_amount, finance_number, status_ok)
                SELECT get_serialnumber('opd_opi_fn_cr_list_id'),o.vn,vp.pttype,o.vstdate,o.vsttime,o.staff,v.uc_money,get_serialnumber('finance_number'),'Y'
                FROM vn_stat v,ovst o,visit_pttype vp
                WHERE v.vn=o.vn AND vp.vn=o.vn AND o.vn=$1
            `, [vn]);
            console.log(`[create-rcpt-debt] Step 5 done`);

            // ดึง cr_list_id และ finance_number ใหม่ เพื่อใช้ใน Step 6-7 โดยตรง
            const newCrListResult = await client.query(
                `SELECT opd_opi_fn_cr_list_id, finance_number FROM opd_opi_fn_cr_list WHERE vn=$1 ORDER BY opd_opi_fn_cr_list_id DESC LIMIT 1`, [vn]
            );
            const newCrListId = newCrListResult.rows[0]?.opd_opi_fn_cr_list_id;
            const newFinanceNumber = newCrListResult.rows[0]?.finance_number;
            if (!newCrListId) throw new Error('ไม่พบ opd_opi_fn_cr_list_id หลัง Step 5');
            console.log(`[create-rcpt-debt] new cr_list_id=${newCrListId}, finance_number=${newFinanceNumber}`);

            // Step 5.5: Link opd_opi_fn_tr_detail → opd_opi_fn_cr_list
            // HOSxP cancel chain: rcpt_debt.finance_number → cr_list_id → tr_detail.opd_opi_fn_cr_list_id → tr_list_id → opitemrece.finance_number=NULL
            await client.query(`
                UPDATE opd_opi_fn_tr_detail
                SET opd_opi_fn_cr_list_id = $2
                WHERE opd_opi_fn_tr_list_id = $1
                AND (opd_opi_fn_cr_list_id IS NULL OR opd_opi_fn_cr_list_id = 0)
            `, [newTrListId, newCrListId]);
            console.log(`[create-rcpt-debt] Step 5.5 done — tr_detail.opd_opi_fn_cr_list_id=${newCrListId}`);

            // Step 6: opd_opi_fn_cr_detail
            await client.query(`
                INSERT INTO opd_opi_fn_cr_detail(opd_opi_fn_cr_detail_id, opd_opi_fn_cr_list_id, income, amount_paidst_02, amount_paidst_04, total_amount, original_total_amount)
                SELECT get_serialnumber('opd_opi_fn_cr_detail_id'),$2,op.income,
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),'0',
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END)
                FROM opitemrece op
                WHERE op.vn=$1
                GROUP BY op.income
            `, [vn, newCrListId]);
            console.log(`[create-rcpt-debt] Step 6 done`);

            // Step 7: rcpt_debt (+ vercode) — ใบเดียวต่อ vn (ไม่แยกตาม pttype) ใช้วันที่/เวลาปัจจุบัน (NOW()) แทนวันที่เปิด visit
            await client.query(`
                INSERT INTO rcpt_debt(debt_id, vn, hn, debt_date, debt_time, staff, amount, pt_type, computer, finance_number, pttype, discount_amount, total_amount, debt_date_time, debt_doc_id, department, special_discount_amount, ofc_paid_amount, sss_approval_code)
                SELECT get_serialnumber('rcpt_debt_id'),op.vn,MAX(op.hn),CURRENT_DATE,NOW()::time,MAX(op.staff),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),'OPD','App precheck export',$2,MAX(op.pttype),SUM(op.discount),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),NOW(),
                    MAX(op.pttype) || '/1',
                    'OPD','0','0',$3
                FROM opitemrece op
                WHERE op.vn=$1
                GROUP BY op.vn
            `, [vn, newFinanceNumber, vercode || '']);
            console.log(`[create-rcpt-debt] Step 7 done`);

            // Get the newly inserted debt_id (to avoid joining old cancelled records)
            const newDebtResult = await client.query(
                `SELECT debt_id FROM rcpt_debt WHERE vn=$1 ORDER BY debt_id DESC LIMIT 1`, [vn]
            );
            const newDebtId = newDebtResult.rows[0]?.debt_id;
            if (!newDebtId) throw new Error('ไม่พบ debt_id หลัง Step 7');
            console.log(`[create-rcpt-debt] new debt_id=${newDebtId}`);

            // Step 8: rcpt_debt_detail (ใช้ newDebtId โดยตรง ไม่ join rcpt_debt เพื่อหลีกเลี่ยง debt_id เก่าที่ยกเลิกไปแล้ว)
            await client.query(`
                INSERT INTO rcpt_debt_detail(debt_id, income, amount, discount, total_amount, special_discount)
                SELECT $2::numeric, op.income,
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END),
                    SUM(op.discount),
                    SUM(CASE WHEN op.paidst='02' THEN op.sum_price ELSE 0 END), '0'
                FROM opitemrece op
                WHERE op.vn=$1
                GROUP BY op.income
            `, [vn, newDebtId]);
            console.log(`[create-rcpt-debt] Step 8 done`);

            // Step 9: update opitemrece.finance_number = opd_opi_fn_cr_list.finance_number
            // HOSxP cancel chain clears opitemrece WHERE finance_number = cr_list.finance_number → must match
            // ใส่เลขการเงินเฉพาะรายการ paidst = 02 เท่านั้น รายการอื่นไม่ได้อยู่ในใบแจ้งหนี้ใบนี้
            await client.query(`
                UPDATE opitemrece
                SET finance_number = $2
                WHERE vn = $1 AND paidst = '02'
            `, [vn, newFinanceNumber]);
            console.log(`[create-rcpt-debt] Step 9 done — finance_number(cr_list.finance_number)=${newFinanceNumber}`);

            await client.query('COMMIT');

            // Get the new debt_id
            const r = await client.query(`SELECT debt_id FROM rcpt_debt WHERE vn=$1 ORDER BY debt_id DESC LIMIT 1`, [vn]);
            const debtId = r.rows[0]?.debt_id;
            await client.end();
            console.log(`[create-rcpt-debt] SUCCESS vn=${vn}, debt_id=${debtId}, vercode=${vercode}`);
            res.json({ success: true, debt_id: debtId });
        } catch (stepErr) {
            await client.query('ROLLBACK');
            await client.end();
            console.error(`[create-rcpt-debt] ROLLBACK vn=${vn}:`, stepErr.message);
            res.json({ success: false, error: stepErr.message });
        }
    } catch (error) {
        console.error('create-rcpt-debt error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 5b. Debug billtran conditions
app.post('/api/debug-billtran', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';
        const isPg = type === 'postgresql';
        const results = {};

        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();

            // Check 1: ovst records for date
            const r1 = await client.query(`SELECT COUNT(*) AS cnt FROM ovst WHERE vstdate BETWEEN $1 AND $2`, [dateFrom, dateTo]);
            results.ovst_count = r1.rows[0].cnt;

            // Check 2: opitemrece paidst='02' for date
            const r2 = await client.query(`SELECT COUNT(*) AS cnt FROM opitemrece WHERE vstdate::date BETWEEN $1 AND $2 AND paidst = '02'`, [dateFrom, dateTo]);
            results.opitemrece_paid_count = r2.rows[0].cnt;

            // Check 3: ovst + pttype filter
            let pttypeSql = `SELECT COUNT(*) AS cnt FROM ovst ov LEFT JOIN visit_pttype vp ON vp.vn = ov.vn WHERE ov.vstdate BETWEEN $1 AND $2 AND vp.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND hipdata_code = '${hipdataCode}')`;
            if (selectedPttypes && selectedPttypes.length > 0) {
                const lst = selectedPttypes.map(p => `'${p}'`).join(',');
                pttypeSql += ` AND vp.pttype IN (${lst})`;
            }
            const r3 = await client.query(pttypeSql, [dateFrom, dateTo]);
            results.ovst_pttype_count = r3.rows[0].cnt;

            // Check 4: ovst + pttype + paidst subquery
            let combinedSql = `SELECT COUNT(*) AS cnt FROM ovst ov LEFT JOIN visit_pttype vp ON vp.vn = ov.vn WHERE ov.vstdate BETWEEN $1 AND $2 AND vp.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND hipdata_code = '${hipdataCode}')`;
            if (selectedPttypes && selectedPttypes.length > 0) {
                const lst = selectedPttypes.map(p => `'${p}'`).join(',');
                combinedSql += ` AND vp.pttype IN (${lst})`;
            }
            combinedSql += ` AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN $1 AND $2 AND opx2.paidst = '02')`;
            const r4 = await client.query(combinedSql, [dateFrom, dateTo]);
            results.after_paidst_filter = r4.rows[0].cnt;

            // Check 5: add rcpt_debt total_amount > 0
            let fullSql = combinedSql.replace('SELECT COUNT(*) AS cnt FROM ovst', 'SELECT COUNT(*) AS cnt FROM ovst ov2');
            fullSql = `SELECT COUNT(*) AS cnt FROM ovst ov LEFT JOIN visit_pttype vp ON vp.vn = ov.vn LEFT JOIN rcpt_debt rd ON rd.vn = ov.vn WHERE ov.vstdate BETWEEN $1 AND $2 AND vp.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND hipdata_code = '${hipdataCode}')`;
            if (selectedPttypes && selectedPttypes.length > 0) {
                const lst = selectedPttypes.map(p => `'${p}'`).join(',');
                fullSql += ` AND vp.pttype IN (${lst})`;
            }
            fullSql += ` AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN $1 AND $2 AND opx2.paidst = '02') AND rd.total_amount > 0`;
            const r5 = await client.query(fullSql, [dateFrom, dateTo]);
            results.after_total_amount_filter = r5.rows[0].cnt;

            await client.end();
        } else {
            results.error = 'MySQL debug not implemented';
        }

        console.log(`[debug-billtran] dateFrom=${dateFrom}, dateTo=${dateTo}`, results);
        res.json({ success: true, results });
    } catch (error) {
        console.error('debug-billtran error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 6. ดึงข้อมูล BillItems
app.post('/api/get-billitems', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 10000 });
            await client.connect();

            const query = `
                WITH ov AS MATERIALIZED (
                    SELECT ovsrc.hn, ovsrc.vn, ovsrc.vstdate FROM ovst ovsrc
                    WHERE ovsrc.vstdate BETWEEN $1 AND $2
                    ${pttypeCondition.replace(/\bov\./g, 'ovsrc.')}
                    AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ovsrc.vn AND opx2.vstdate BETWEEN $1 AND $2 AND opx2.paidst = '02')
                )
                SELECT ov.hn, CONCAT(pt.pname, pt.fname,' ',pt.lname) AS ptname, ov.vn,
                    rd.debt_id AS invno, (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_debt_id,
                    ov.vstdate,
                    substring(dc.chrgitem_code1,1,1) AS billmuad,
                    (CASE WHEN dc.chrgitem_code1 IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_billmuad,
                    op.hos_guid,
                    op.icode,
                    op.income,
                    (CASE WHEN op.income IN ('03','04','17') THEN dr.sks_drug_code ELSE n.billcode END) AS stdcode,
                    (CASE
                        WHEN op.income IN ('03','04','17')
                            THEN (CASE WHEN COALESCE(TRIM(dr.sks_drug_code),'') = '' THEN 'N' ELSE 'Y' END)
                        ELSE (CASE WHEN COALESCE(TRIM(n.billcode),'') = '' AND op.paidst = '02' THEN 'N' ELSE 'Y' END)
                    END) AS check_stdcode,
                    (CASE WHEN op.income IN ('03','04','17') THEN CONCAT(dr.name,' ',dr.strength,' ',dr.units) ELSE n.name END) AS "desc",
                    op.qty,
                    (CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_qty,
                    op.unitprice AS up,
                    (CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_up,
                    op.sum_price AS chargeamt,
                    (CASE WHEN op.sum_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_chargeamt,
                    (CASE WHEN op.income IN ('03','04','17') THEN dr.sks_price ELSE n.sks_coverage_price END) AS claimup,
                    (CASE WHEN (dr.sks_price IS NOT NULL OR n.sks_coverage_price IS NOT NULL OR dr.sks_price > 0 OR n.sks_coverage_price > 0) THEN 'Y' ELSE 'N' END) AS check_claimup,
                    (op.qty * op.unitprice) AS claimamount, ds.icode AS ds_icode,
                    (CASE
                        WHEN op.income IN ('03','04','17')
                            THEN (CASE WHEN COALESCE(dr.sks_price, 0) >= 1 AND ds.icode IS NOT NULL THEN 'Y' ELSE 'N' END)
                        ELSE (CASE WHEN COALESCE(n.sks_coverage_price, 0) >= 1 AND n.enable_sks_opd = 'Y' THEN 'Y' ELSE 'N' END)
                    END) AS check_claimamount,
                    ov.vn AS svrefid, 'OP1' AS claimcat,
                    (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN ds.icode IS NOT NULL THEN 'Y' ELSE 'N' END)
                        ELSE (CASE WHEN n.enable_sks_opd = 'Y' THEN 'Y' ELSE 'N' END) END) AS enable_sks_opd
                FROM ov
                    LEFT JOIN opitemrece op ON op.vn = ov.vn
                    LEFT JOIN rcpt_debt rd ON rd.debt_id = (
                        SELECT MAX(rd2.debt_id) FROM rcpt_debt rd2
                        WHERE rd2.vn = ov.vn AND rd2.total_amount > 0)
                    LEFT JOIN nondrugitems n ON n.icode = op.icode
                    LEFT JOIN drugitems dr ON dr.icode = op.icode
                    LEFT JOIN patient pt ON pt.hn = ov.hn
                    LEFT JOIN income ic ON ic.income = op.income
                    LEFT JOIN drg_chrgitem dc ON dc.drg_chrgitem_id = ic.drg_chrgitem_id
                    LEFT JOIN drugitems_sks ds ON ds.icode = dr.icode
                GROUP BY op.hos_guid, ov.hn, pt.pname, pt.fname, pt.lname, rd.debt_id, ov.vstdate,
                    op.income, dc.chrgitem_code1, ds.icode, op.icode, dr.sks_drug_code, n.billcode,
                    dr.name, dr.strength, dr.units, n.name,
                    op.qty, op.unitprice, op.sum_price, op.paidst, dr.sks_price, n.sks_coverage_price,
                    ov.vn, n.enable_sks_opd
                LIMIT 1000
            `;

            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });

        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });

            const query = `
                WITH ov AS (
                    SELECT ovsrc.hn, ovsrc.vn, ovsrc.vstdate FROM ovst ovsrc
                    WHERE ovsrc.vstdate BETWEEN ? AND ?
                    ${pttypeCondition.replace(/\bov\./g, 'ovsrc.')}
                    AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ovsrc.vn AND opx2.vstdate BETWEEN ? AND ? AND opx2.paidst = '02')
                )
                SELECT ov.hn, CONCAT(pt.pname, pt.fname,' ',pt.lname) AS ptname, ov.vn,
                    rd.debt_id AS invno, (CASE WHEN rd.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_debt_id,
                    ov.vstdate,
                    substring(dc.chrgitem_code1,1,1) AS billmuad,
                    (CASE WHEN dc.chrgitem_code1 IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_billmuad,
                    op.hos_guid,
                    op.icode,
                    op.income,
                    (CASE WHEN op.income IN ('03','04','17') THEN dr.sks_drug_code ELSE n.billcode END) AS stdcode,
                    (CASE
                        WHEN op.income IN ('03','04','17')
                            THEN (CASE WHEN COALESCE(TRIM(dr.sks_drug_code),'') = '' THEN 'N' ELSE 'Y' END)
                        ELSE (CASE WHEN COALESCE(TRIM(n.billcode),'') = '' AND op.paidst = '02' THEN 'N' ELSE 'Y' END)
                    END) AS check_stdcode,
                    (CASE WHEN op.income IN ('03','04','17') THEN CONCAT(dr.name,' ',dr.strength,' ',dr.units) ELSE n.name END) AS \`desc\`,
                    op.qty,
                    (CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_qty,
                    op.unitprice AS up,
                    (CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_up,
                    op.sum_price AS chargeamt,
                    (CASE WHEN op.sum_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_chargeamt,
                    (CASE WHEN op.income IN ('03','04','17') THEN dr.sks_price ELSE n.sks_coverage_price END) AS claimup,
                    (CASE WHEN (dr.sks_price IS NOT NULL OR n.sks_coverage_price IS NOT NULL OR dr.sks_price > 0 OR n.sks_coverage_price > 0) THEN 'Y' ELSE 'N' END) AS check_claimup,
                    (op.qty * op.unitprice) AS claimamount, ds.icode AS ds_icode,
                    (CASE
                        WHEN op.income IN ('03','04','17')
                            THEN (CASE WHEN COALESCE(dr.sks_price, 0) >= 1 AND ds.icode IS NOT NULL THEN 'Y' ELSE 'N' END)
                        ELSE (CASE WHEN COALESCE(n.sks_coverage_price, 0) >= 1 AND n.enable_sks_opd = 'Y' THEN 'Y' ELSE 'N' END)
                    END) AS check_claimamount,
                    ov.vn AS svrefid, 'OP1' AS claimcat,
                    (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN ds.icode IS NOT NULL THEN 'Y' ELSE 'N' END)
                        ELSE (CASE WHEN n.enable_sks_opd = 'Y' THEN 'Y' ELSE 'N' END) END) AS enable_sks_opd
                FROM ov
                    LEFT JOIN opitemrece op ON op.vn = ov.vn
                    LEFT JOIN rcpt_debt rd ON rd.debt_id = (
                        SELECT MAX(rd2.debt_id) FROM rcpt_debt rd2
                        WHERE rd2.vn = ov.vn AND rd2.total_amount > 0)
                    LEFT JOIN nondrugitems n ON n.icode = op.icode
                    LEFT JOIN drugitems dr ON dr.icode = op.icode
                    LEFT JOIN patient pt ON pt.hn = ov.hn
                    LEFT JOIN income ic ON ic.income = op.income
                    LEFT JOIN drg_chrgitem dc ON dc.drg_chrgitem_id = ic.drg_chrgitem_id
                    LEFT JOIN drugitems_sks ds ON ds.icode = dr.icode
                GROUP BY op.hos_guid, ov.hn, pt.pname, pt.fname, pt.lname, rd.debt_id, ov.vstdate,
                    op.income, dc.chrgitem_code1, ds.icode, op.icode, dr.sks_drug_code, n.billcode,
                    dr.name, dr.strength, dr.units, n.name,
                    op.qty, op.unitprice, op.sum_price, op.paidst, dr.sks_price, n.sks_coverage_price,
                    ov.vn, n.enable_sks_opd
                LIMIT 1000
            `;

            const [rows] = await connection.execute(query, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }

    } catch (error) {
        console.error('BillItems query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 7. ดึงข้อมูล OPService
app.post('/api/get-opservice', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => {
            const ph1 = pg ? '$1' : '?';
            const ph2 = pg ? '$2' : '?';
            return `
                SELECT ov.vstdate, ov.vn,
                  CONCAT(pa.pname, pa.fname, ' ', pa.lname) AS name,
                  MAX(rc.debt_id) AS invno,
                  MAX(CASE WHEN rc.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                  ov.vn AS svid,
                  MAX(CASE
                    WHEN n.income='11' THEN 'OP'
                    WHEN n.income='12' THEN 'EC'
                    WHEN n.income='07' THEN 'LB'
                    WHEN n.income='08' THEN 'XR'
                    WHEN n.income='09' THEN 'IV'
                    ELSE 'ZZ' END) AS class,
                  (SELECT hospitalcode FROM opdconfig LIMIT 1) AS hcode,
                  pa.hn, pa.cid AS pid, '1' AS careaccount,
                  NULL AS typeserv, ot.export_code AS typein,
                  CASE WHEN ot.export_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_typein,
                  st.export_code AS typeout,
                  CASE WHEN st.export_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_typeout,
                  oa.nextdate AS dtappoint,
                  MAX(d.licenseno) AS svpid,
                  MAX(CASE WHEN d.licenseno IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_svpid,
                  s.nhso_code AS clinic,
                  CONCAT(ov.vstdate, ' ', ov.vsttime) AS begdt,
                  NULL AS enddt,
                  n.billcode AS lccode,
                  MAX(CASE WHEN di.icd10 IS NOT NULL AND di.icd10<>'' THEN 'TT' ELSE '' END) AS codeset,
                  MAX(CASE WHEN di.icd10 IS NOT NULL AND di.icd10<>'' THEN 'Y' ELSE 'N' END) AS check_codeset,
                  MAX(n.billcode) AS stdcode,
                  MAX(CASE WHEN n.billcode IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_stdcode,
                  MIN(n.icode) AS icode,
                  MIN(n.name) AS item_name,
                  ${pg ? "STRING_AGG(DISTINCT CASE WHEN n.icode IS NOT NULL THEN CONCAT(n.icode, ' ', n.name) END, ', ')" : "GROUP_CONCAT(DISTINCT CASE WHEN n.icode IS NOT NULL THEN CONCAT(n.icode, ' ', n.name) END SEPARATOR ', ')"} AS item_list,
                  NULL AS svcharge,
                  (CASE WHEN oa.nextdate IS NOT NULL THEN 'Y' ELSE 'N' END) AS completion,
                  NULL AS svtxcode, 'OPD1' AS claimcat
                FROM ovst ov
                  LEFT JOIN patient pa ON pa.hn = ov.hn
                  LEFT JOIN rcpt_debt rc ON rc.vn = ov.vn AND rc.total_amount > 0
                  LEFT JOIN ovstist ot ON ot.ovstist = ov.ovstist
                  LEFT JOIN ovstost st ON st.ovstost = ov.ovstost
                  LEFT JOIN opitemrece oi ON oi.vn = ov.vn
                  LEFT JOIN nondrugitems n ON n.icode = oi.icode
                  LEFT JOIN ovstdiag di ON di.vn = ov.vn AND di.diagtype = '1'
                  LEFT JOIN doctor d ON d.code = di.doctor
                  LEFT JOIN oapp oa ON oa.vn = ov.vn
                  LEFT JOIN spclty s ON s.spclty = ov.spclty
                WHERE ov.vstdate BETWEEN ${ph1} AND ${ph2}
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ${ph1} AND ${ph2} AND opx2.paidst = '02')
                GROUP BY ov.vn, ov.vstdate, ov.vsttime, oa.nextdate,
                  pa.pname, pa.fname, pa.lname, pa.hn, pa.cid,
                  ov.ovstist, ov.ovstost, s.nhso_code, n.billcode, ot.export_code, st.export_code
                ORDER BY ov.vn
            `;
        };

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`SET statement_timeout = 180000`); // 3 นาที
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            try { await connection.execute(`SET SESSION max_execution_time = 180000`); } catch(e) {} // 3 นาที (MySQL 5.7.8+)
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }

    } catch (error) {
        console.error('OPService query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 8. ดึงข้อมูล DispensedItem
app.post('/api/get-dispenseditem', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => `
            WITH ov AS ${pg ? 'MATERIALIZED ' : ''}(
              SELECT ovsrc.vn FROM ovst ovsrc
              WHERE ovsrc.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
              ${pttypeCondition.replace(/\bov\./g, 'ovsrc.')}
              AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ovsrc.vn AND opx2.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'} AND opx2.paidst = '02')
            )
            SELECT od.opi_dispense_id,
              (CASE WHEN od.opi_dispense_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_opi_dispense_id,
              op.vn,
              op.icode,
              (CASE WHEN op.icode IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_icode,
              op.qty,
              (CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_qty,
              op.drugusage,
              (CASE WHEN (op.drugusage IS NULL OR op.drugusage = '') THEN 'N' ELSE 'Y' END) AS check_drugusaged,
              op.vstdate,
              op.sum_price,
              (CASE WHEN op.sum_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_sum_price,
              no.sks_product_category_id,
              di.icode AS icode1,
              (CASE WHEN di.icode IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_icode1,
              di.sks_drug_code,
              (CASE WHEN di.sks_drug_code IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_sks_drug_code,
              di.units,
              (CASE WHEN di.units IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_units,
              ds.shortlist,
              (CASE WHEN ds.shortlist IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_shortlist,
              ds.drugusage AS drugusage1,
              (CASE WHEN ds.drugusage IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_drugusage,
              op.unitprice AS unitprice1,
              (CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_unitprice,
              di.sks_reimb_price,
              (CASE WHEN di.sks_reimb_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_sks_reimb_price,
              SUM(op.qty * di.sks_reimb_price) AS reimbamt,
              'prdSeCode' AS prdSeCode,
              'claimcout' AS claimcout,
              'claimcat' AS claimcat,
              'multiDisp' AS multiDisp,
              'supplyfor' AS supplyfor
            FROM opitemrece op
              INNER JOIN ov ON ov.vn = op.vn
              LEFT JOIN opi_dispense od ON od.hos_guid = op.hos_guid
              LEFT JOIN nondrugitems no ON no.icode = op.icode
              LEFT JOIN drugitems di ON di.icode = op.icode
              LEFT JOIN drugusage ds ON ds.drugusage = op.drugusage
            WHERE op.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
            GROUP BY op.vn, od.opi_dispense_id, op.icode, op.qty, op.drugusage, op.vstdate,
              op.income, op.sum_price, no.sks_product_category_id, di.icode, di.sks_drug_code,
              od.dose, od.unit_name, od.frequency_code, od.usage_unit_code,
              di.units, ds.shortlist, ds.drugusage, op.unitprice, di.sks_reimb_price
            LIMIT 1000
        `;

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 60000 });
            await client.connect();
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('DispensedItem query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 8b. ดึงข้อมูล DispensedItem สำหรับ CSOP (เบิกจ่ายตรงข้าราชการ)
// CSOP — ป้องกัน T84 และ T72
// ----------------------------------------------------------------------------
// สองเมนูนี้ทำงานเหมือนกันคือ ลบรายการค่าบริการ 50 บาท (billcode 55020 / 55021)
// ออกจากวิสิตที่ไม่ควรมี ต่างกันแค่เงื่อนไขว่า "วิสิตแบบไหนที่ไม่ควรมี"
//   T84  วิสิตที่ไม่มียา (ไม่มีรายการหมวด income 03 หรือ 17)
//   T72  วิสิตที่มีค่าบริการ billcode 21301 อยู่ด้วย
// จึงใช้โค้ดชุดเดียวกัน แยกเงื่อนไขไว้ในตารางสเปกด้านล่าง
const T84_BILLCODE = ['55020', '55021'];   // ค่าบริการ 50 บาท ตัวที่จะถูกลบ
const T84_DRUG_INCOME = ['03', '17'];      // หมวดที่ถือว่าเป็นยา

const CSOP_FEE_MENUS = {
    t84: {
        label: 'T84',
        // ไม่มียาในวิสิตนี้
        where: (q) => `NOT EXISTS (
                    SELECT 1 FROM opitemrece od
                    WHERE od.vn = ov.vn AND od.income IN (${q(T84_DRUG_INCOME)})
                )`,
        // ตรวจซ้ำก่อนลบ — ยังเข้าเงื่อนไขอยู่ไหม
        recheck: (P, q) => ({
            sql: `SELECT 1 AS x FROM opitemrece od
                  WHERE od.vn = ${P(1)} AND od.income IN (${q(T84_DRUG_INCOME)})`,
            wantRows: false,   // ต้องไม่เจอ (ไม่มียา) ถึงจะลบได้
            skipMsg: 'วิสิตนี้มีรายการยาแล้ว ค่าบริการเบิกได้ตามปกติ'
        })
    },
    t72: {
        label: 'T72',
        // มีค่าบริการ billcode 21301 อยู่ด้วย
        where: (q) => `EXISTS (
                    SELECT 1 FROM opitemrece o21
                    JOIN nondrugitems n21 ON n21.icode = o21.icode
                    WHERE o21.vn = ov.vn AND n21.billcode = '21301'
                )`,
        recheck: (P, q) => ({
            sql: `SELECT 1 AS x FROM opitemrece o21
                  JOIN nondrugitems n21 ON n21.icode = o21.icode
                  WHERE o21.vn = ${P(1)} AND n21.billcode = '21301'`,
            wantRows: true,    // ต้องเจอ 21301 ถึงจะลบได้
            skipMsg: 'วิสิตนี้ไม่มีค่าบริการ billcode 21301 แล้ว'
        })
    }
};

// ---------------- หน้าทะเบียน ----------------
async function csopFeeList(req, res, menu) {
    try {
        const S = CSOP_FEE_MENUS[menu];
        const cfg = req.body;
        const { dateFrom, dateTo, hipdata_code } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? ('$' + n) : '?';
        const q = (list) => list.map(c => `'${c}'`).join(',');
        const hipdataCode = hipdata_code || 'OFC';

        // รายการค่าบริการ 50 บาทที่ติดอยู่ในวิสิต
        const feeJoin = `FROM opitemrece of2
                         JOIN nondrugitems nf ON nf.icode = of2.icode
                         WHERE of2.vn = ov.vn AND nf.billcode IN (${q(T84_BILLCODE)})`;

        const feeNameAgg = fsAgg(isPg, 'nf.name', feeJoin);
        const feeCodeAgg = fsAgg(isPg, 'nf.billcode', feeJoin);
        const billAgg    = fsAgg(isPg, 'nb.billcode',
            `FROM opitemrece ob2 JOIN nondrugitems nb ON nb.icode = ob2.icode
             WHERE ob2.vn = ov.vn AND nb.billcode IS NOT NULL AND nb.billcode <> ''`);
        const incomeAgg  = fsAgg(isPg, 'oi2.income',
            `FROM opitemrece oi2 WHERE oi2.vn = ov.vn AND oi2.income IS NOT NULL AND oi2.income <> ''`);

        const sql = `
            SELECT
                ov.vstdate                                   AS "วันที่รับบริการ",
                ov.vsttime                                   AS "เวลารับบริการ",
                ov.hn                                        AS "HN",
                ov.vn                                        AS "VN",
                CONCAT(p.pname, p.fname, ' ', p.lname)       AS "ชื่อ-นามสกุล",
                p.cid                                        AS "เลขบัตรประชาชน",
                (SELECT COUNT(*) ${feeJoin})                 AS "จำนวนรายการที่ต้องลบ",
                (SELECT COALESCE(SUM(of2.sum_price), 0) ${feeJoin})
                                                             AS "ยอดเงินที่ต้องลบ",
                ${feeCodeAgg}                                AS "billcode ที่พบ",
                ${feeNameAgg}                                AS "รายการค่าบริการ",
                ov.pttype                                    AS "รหัสสิทธิ",
                ptt.name                                     AS "ชื่อสิทธิ",
                ${billAgg}                                   AS "billcode ทั้งหมดในวิสิต",
                ${incomeAgg}                                 AS "หมวดค่าใช้จ่ายในวิสิต"
            FROM ovst ov
            LEFT JOIN patient p   ON p.hn = ov.hn
            LEFT JOIN pttype ptt  ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- สิทธิข้าราชการ
                AND ov.pttype IN (
                    SELECT pt2.pttype FROM pttype pt2 WHERE ${hipdataFilter(hipdataCode)}
                )
                -- มีค่าบริการ 50 บาทติดอยู่
                AND EXISTS (
                    SELECT 1 FROM opitemrece oe
                    JOIN nondrugitems ne ON ne.icode = oe.icode
                    WHERE oe.vn = ov.vn AND ne.billcode IN (${q(T84_BILLCODE)})
                )
                -- เงื่อนไขเฉพาะของเมนูนี้
                AND ${S.where(q)}
            ORDER BY ov.vstdate, ov.vn
        `;

        const rows = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo])).map(r => {
            const o = {};
            Object.keys(r).forEach(k => { o[k] = r[k]; });
            o['_bad'] = ['จำนวนรายการที่ต้องลบ', 'ยอดเงินที่ต้องลบ'];
            return o;
        });

        const totalAmount = rows.reduce((a, r) => a + Number(r['ยอดเงินที่ต้องลบ'] || 0), 0);

        console.log(`[get-csop-${menu}] ${dateFrom} - ${dateTo} พบ ${rows.length} วิสิต`);
        res.json({ success: true, data: rows, count: rows.length, totalAmount, billcodes: T84_BILLCODE });
    } catch (error) {
        console.error(`get-csop-${menu} error:`, error);
        res.json({ success: false, error: error.message });
    }
}

// ---------------- ลบค่าบริการ 50 บาท ----------------
// ตรวจใหม่ฝั่ง server ทุกครั้งว่าวิสิตยังเข้าเงื่อนไขของเมนูนั้นอยู่ ถึงจะลบให้
async function csopFeeDelete(req, res, menu) {
    const unlock = await fsLockWrites();   // ต่อคิว กันชนกับคำขอเขียนอื่น
    try {
        const S = CSOP_FEE_MENUS[menu];
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? ('$' + n) : '?';
        const q = (list) => list.map(c => `'${c}'`).join(',');
        const guard = S.recheck(P, q);

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const run = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let done = 0, removedRows = 0, removedAmount = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, removed: 0, amount: 0, skip: null, error: null };
                try {
                    const hit = await run(guard.sql, [vn]);
                    if ((hit.length > 0) !== guard.wantRows) {
                        detail.skip = guard.skipMsg;
                        skipped++; results.push(detail); continue;
                    }

                    // ยอดเงินที่กำลังจะลบ เก็บไว้รายงานก่อนลบจริง
                    const sum = await run(
                        `SELECT COALESCE(SUM(of2.sum_price), 0) AS amt, COUNT(*) AS cnt
                         FROM opitemrece of2 JOIN nondrugitems nf ON nf.icode = of2.icode
                         WHERE of2.vn = ${P(1)} AND nf.billcode IN (${q(T84_BILLCODE)})`, [vn]);
                    const cnt = Number((sum[0] && (sum[0].cnt !== undefined ? sum[0].cnt : sum[0].CNT)) || 0);
                    const amt = Number((sum[0] && (sum[0].amt !== undefined ? sum[0].amt : sum[0].AMT)) || 0);

                    if (!cnt) {
                        detail.skip = 'ไม่มีรายการค่าบริการ ' + T84_BILLCODE.join('/') + ' ในวิสิตนี้แล้ว';
                        skipped++; results.push(detail); continue;
                    }

                    const del = `DELETE FROM opitemrece
                                 WHERE vn = ${P(1)} AND icode IN (
                                     SELECT nf.icode FROM nondrugitems nf
                                     WHERE nf.billcode IN (${q(T84_BILLCODE)}))`;
                    let n;
                    if (isPg) {
                        n = (await conn.query(del, [vn])).rowCount || 0;
                    } else {
                        const [r] = await conn.execute(del, [vn]);
                        n = r.affectedRows || 0;
                    }

                    detail.removed = n;
                    detail.amount = amt;
                    removedRows += n;
                    removedAmount += amt;
                    done++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, done, removedRows, removedAmount, skipped, failed, errors, results });
    } catch (error) {
        console.error(`delete-csop-${menu}-items error:`, error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
}

app.post('/api/get-csop-t84',         (req, res) => csopFeeList(req, res, 't84'));
app.post('/api/get-csop-t72',         (req, res) => csopFeeList(req, res, 't72'));
app.post('/api/delete-csop-t84-items', (req, res) => csopFeeDelete(req, res, 't84'));
app.post('/api/delete-csop-t72-items', (req, res) => csopFeeDelete(req, res, 't72'));


app.post('/api/get-csop-dispenseditem', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'OFC';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => `
            WITH ov AS ${pg ? 'MATERIALIZED ' : ''}(
              SELECT ovsrc.vn FROM ovst ovsrc
              WHERE ovsrc.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
              ${pttypeCondition.replace(/\bov\./g, 'ovsrc.')}
              AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ovsrc.vn AND opx2.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'} AND opx2.paidst = '02')
            )
            SELECT op.vstdate AS vstdate,
              ov.vn AS dispid,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_product_category_id
                WHEN NOT op.income IN ('03','04','17') THEN no.sks_product_category_id
                ELSE NULL END) AS prdcat,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_product_category_id IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.sks_product_category_id IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_prdcat,
              op.icode AS hospdrgid,
              op.income,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_drug_code
                WHEN NOT op.income IN ('03','04','17') THEN no.billcode
                ELSE NULL END) AS drgid,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_drug_code IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.billcode IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_drgid,
              di.sks_dfs_code AS dfscode,
              di.sks_dfs_text AS dfstext,
              di.packqty AS packsize,
              op.drugusage AS sigcode,
              (CASE WHEN op.income IN ('03','04','17') AND (op.drugusage IS NULL OR op.drugusage = '') THEN 'N' ELSE 'Y' END) AS check_sigcode,
              ds.shortlist AS sigtext,
              (CASE WHEN ds.shortlist LIKE '1%' AND (op.drugusage IS NULL OR op.drugusage = '') THEN 'N' ELSE 'Y' END) AS check_sigtext,
              op.qty AS quantity,
              (CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_quantity,
              op.unitprice AS unitprice,
              (CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_unitprice,
              op.sum_price AS chargeamt,
              (CASE WHEN op.sum_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_chargeamt,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_reimb_price
                WHEN NOT op.income IN ('03','04','17') THEN no.sks_coverage_price
                ELSE NULL END) AS reimbprice,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_reimb_price IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.sks_coverage_price IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_reimbprice,
              SUM(op.qty * di.sks_reimb_price) AS reimbamt,
              '0' AS prdsecode,
              'OD' AS claimcont,
              'OP1' AS claimcat,
              NULL AS multidisp,
              NULL AS supplyfor
            FROM opitemrece op
              INNER JOIN ov ON ov.vn = op.vn
              LEFT JOIN opi_dispense od ON od.hos_guid = op.hos_guid
              LEFT JOIN nondrugitems no ON no.icode = op.icode
              LEFT JOIN drugitems di ON di.icode = op.icode
              LEFT JOIN drugusage ds ON ds.drugusage = op.drugusage
            WHERE op.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
            GROUP BY ov.vn, op.icode, op.qty, op.drugusage, op.vstdate,
              op.income, op.sum_price, no.sks_product_category_id, di.icode, di.sks_drug_code,
              od.dose, od.unit_name, od.frequency_code, od.usage_unit_code,
              di.units, ds.shortlist, ds.drugusage, op.unitprice, di.sks_reimb_price, no.billcode, no.sks_coverage_price
            ORDER BY ov.vn
            LIMIT 1000
        `;

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 60000 });
            await client.connect();
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CSOP DispensedItem query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 8x. ดึงข้อมูล DispensedItem สำหรับ SSOP
app.post('/api/get-ssop-dispenseditem', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => `
            WITH ov AS ${pg ? 'MATERIALIZED ' : ''}(
              SELECT ovsrc.vn FROM ovst ovsrc
              WHERE ovsrc.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
              ${pttypeCondition.replace(/\bov\./g, 'ovsrc.')}
              AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ovsrc.vn AND opx2.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'} AND opx2.paidst = '02')
            )
            SELECT op.vstdate AS vstdate,
              ov.vn AS dispid,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_product_category_id
                WHEN NOT op.income IN ('03','04','17') THEN no.sks_product_category_id
                ELSE NULL END) AS prdcat,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_product_category_id IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.sks_product_category_id IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_prdcat,
              op.icode AS hospdrgid,
              op.income,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_drug_code
                WHEN NOT op.income IN ('03','04','17') THEN no.billcode
                ELSE NULL END) AS drgid,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_drug_code IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.billcode IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_drgid,
              di.sks_dfs_code AS dfscode,
              di.sks_dfs_text AS dfstext,
              di.packqty AS packsize,
              op.drugusage AS sigcode,
              (CASE WHEN op.income IN ('03','04','17') AND (op.drugusage IS NULL OR op.drugusage = '') THEN 'N' ELSE 'Y' END) AS check_sigcode,
              ds.shortlist AS sigtext,
              (CASE WHEN ds.shortlist LIKE '1%' AND (op.drugusage IS NULL OR op.drugusage = '') THEN 'N' ELSE 'Y' END) AS check_sigtext,
              op.qty AS quantity,
              (CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_quantity,
              op.unitprice AS unitprice,
              (CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_unitprice,
              op.sum_price AS chargeamt,
              (CASE WHEN op.sum_price IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_chargeamt,
              (CASE
                WHEN op.income IN ('03','04','17') THEN di.sks_reimb_price
                WHEN NOT op.income IN ('03','04','17') THEN no.sks_coverage_price
                ELSE NULL END) AS reimbprice,
              (CASE WHEN op.income IN ('03','04','17') THEN (CASE WHEN di.sks_reimb_price IS NOT NULL THEN 'Y' ELSE 'N' END)
                ELSE (CASE WHEN no.sks_coverage_price IS NOT NULL THEN 'Y' ELSE 'N' END) END) AS check_reimbprice,
              SUM(op.qty * di.sks_reimb_price) AS reimbamt,
              '0' AS prdsecode,
              'OD' AS claimcont,
              'OP1' AS claimcat,
              NULL AS multidisp,
              NULL AS supplyfor
            FROM opitemrece op
              INNER JOIN ov ON ov.vn = op.vn
              LEFT JOIN opi_dispense od ON od.hos_guid = op.hos_guid
              LEFT JOIN nondrugitems no ON no.icode = op.icode
              LEFT JOIN drugitems di ON di.icode = op.icode
              LEFT JOIN drugusage ds ON ds.drugusage = op.drugusage
            WHERE op.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
            GROUP BY ov.vn, op.icode, op.qty, op.drugusage, op.vstdate,
              op.income, op.sum_price, no.sks_product_category_id, di.icode, di.sks_drug_code,
              od.dose, od.unit_name, od.frequency_code, od.usage_unit_code,
              di.units, ds.shortlist, ds.drugusage, op.unitprice, di.sks_reimb_price, no.billcode, no.sks_coverage_price
            ORDER BY ov.vn
            LIMIT 1000
        `;

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 60000 });
            await client.connect();
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('SSOP DispensedItem query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 9x. ดึงข้อมูล Dispensing
app.post('/api/get-dispensing', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => {
            const ph1 = pg ? '$1' : '?';
            const ph2 = pg ? '$2' : '?';
            return `
                SELECT ov.vstdate,
                  CONCAT(pa.pname, pa.fname, ' ', pa.lname) AS name,
                  (SELECT hospitalcode FROM opdconfig LIMIT 1) AS providerid,
                  ov.vn AS dispid,
                  MAX(rc.debt_id) AS invno,
                  MAX(CASE WHEN rc.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                  pa.hn, pa.cid AS pid,
                  NULL AS dispdt,
                  MAX(d.licenseno) AS prescb,
                  COUNT(oi.icode) AS itemcnt,
                  SUM(oi.unitprice) AS chargeamt,
                  NULL AS claimamt,
                  rc.paid AS paid,
                  NULL AS otherpay,
                  'HP' AS reimburser,
                  'CS' AS benefitplan,
                  '1' AS dispestat,
                  ov.vn AS svid,
                  NULL AS daycover
                FROM ovst ov
                  LEFT JOIN patient pa ON pa.hn = ov.hn
                  LEFT JOIN rcpt_debt rc ON rc.vn = ov.vn AND rc.total_amount > 0
                  LEFT JOIN opitemrece oi ON oi.vn = ov.vn
                  LEFT JOIN ovstdiag di ON di.vn = ov.vn AND di.diagtype = '1'
                  LEFT JOIN doctor d ON d.code = di.doctor
                WHERE ov.vstdate BETWEEN ${ph1} AND ${ph2}
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ${ph1} AND ${ph2} AND opx2.paidst = '02')
                GROUP BY ov.vn, ov.vstdate,
                  pa.pname, pa.fname, pa.lname, pa.hn, pa.cid,
                  rc.paid
                ORDER BY ov.vn
            `;
        };

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`SET statement_timeout = 180000`);
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            try { await connection.execute(`SET SESSION max_execution_time = 180000`); } catch(e) {}
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('Dispensing query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 9y. ดึงข้อมูล Dispensing สำหรับ SSOP (รหัสกำกับสิทธิ SS)
app.post('/api/get-ssop-dispensing', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => {
            const ph1 = pg ? '$1' : '?';
            const ph2 = pg ? '$2' : '?';
            return `
                SELECT ov.vstdate,
                  CONCAT(pa.pname, pa.fname, ' ', pa.lname) AS name,
                  (SELECT hospitalcode FROM opdconfig LIMIT 1) AS providerid,
                  ov.vn AS dispid,
                  MAX(rc.debt_id) AS invno,
                  MAX(CASE WHEN rc.debt_id IS NOT NULL THEN 'Y' ELSE 'N' END) AS check_invno,
                  pa.hn, pa.cid AS pid,
                  NULL AS dispdt,
                  MAX(d.licenseno) AS prescb,
                  COUNT(oi.icode) AS itemcnt,
                  SUM(oi.unitprice) AS chargeamt,
                  NULL AS claimamt,
                  rc.paid AS paid,
                  NULL AS otherpay,
                  'HP' AS reimburser,
                  'SS' AS benefitplan,
                  '1' AS dispestat,
                  ov.vn AS svid,
                  NULL AS daycover
                FROM ovst ov
                  LEFT JOIN patient pa ON pa.hn = ov.hn
                  LEFT JOIN rcpt_debt rc ON rc.vn = ov.vn AND rc.total_amount > 0
                  LEFT JOIN opitemrece oi ON oi.vn = ov.vn
                  LEFT JOIN ovstdiag di ON di.vn = ov.vn AND di.diagtype = '1'
                  LEFT JOIN doctor d ON d.code = di.doctor
                WHERE ov.vstdate BETWEEN ${ph1} AND ${ph2}
                ${pttypeCondition}
                AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ${ph1} AND ${ph2} AND opx2.paidst = '02')
                GROUP BY ov.vn, ov.vstdate,
                  pa.pname, pa.fname, pa.lname, pa.hn, pa.cid,
                  rc.paid
                ORDER BY ov.vn
            `;
        };

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`SET statement_timeout = 180000`);
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            try { await connection.execute(`SET SESSION max_execution_time = 180000`); } catch(e) {}
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('SSOP Dispensing query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 10. ดึงข้อมูล OPDx
app.post('/api/get-opdx', async (req, res) => {
    try {
        const { host, port, database, user, password, dateFrom, dateTo, selectedPttypes, type, hipdata_code } = req.body;
        const hipdataCode = hipdata_code || 'SSS';

        let pttypeCondition = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const pttypeList = selectedPttypes.map(pt => `'${pt}'`).join(',');
            pttypeCondition = `AND ov.pttype IN (${pttypeList})`;
        } else {
            pttypeCondition = `AND ov.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdataCode)})`;
        }

        const buildQuery = (pg) => `
            SELECT
              ov.hn AS HN,
              ov.vn AS VN,
              ov.vstdate AS vsdate,
              CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS Name,
              (CASE WHEN di.icd10 BETWEEN '0' AND '99999' THEN 'OP' ELSE 'EC' END) AS class,
              CASE WHEN di.icd10 IS NOT NULL THEN 'Y' ELSE 'N' END AS check_class,
              ov.vn AS SvID,
              CASE
                WHEN di.diagtype = '1' THEN '1'
                WHEN di.diagtype = '2' THEN '2'
                WHEN di.diagtype = '3' THEN '3'
                WHEN di.diagtype = '4' THEN '4'
                WHEN di.diagtype IS NULL OR di.diagtype = '' THEN 'N'
                ELSE 'N'
              END AS sl,
              CASE WHEN di.diagtype IS NOT NULL THEN 'Y' ELSE 'N' END AS check_sl,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM doctor_operation dp
                  WHERE dp.vn = di.vn AND dp.icd9 IS NOT NULL AND dp.icd9 <> ''
                ) THEN 'IN'
                WHEN EXISTS (
                  SELECT 1 FROM opitemrece op
                  INNER JOIN nondrugitems n ON n.icode = op.icode
                  INNER JOIN lab_items li ON li.icode = n.icode
                  WHERE op.vn = ov.vn AND li.tmlt_code IS NOT NULL AND li.tmlt_code <> ''
                ) THEN 'LC'
                WHEN di.icd10 IS NOT NULL AND di.icd10 <> '' THEN 'TT'
                ELSE ''
              END AS codeset,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM doctor_operation dp
                  WHERE dp.vn = di.vn AND dp.icd9 IS NOT NULL AND dp.icd9 <> ''
                ) THEN 'Y'
                WHEN EXISTS (
                  SELECT 1 FROM opitemrece op
                  INNER JOIN nondrugitems n ON n.icode = op.icode
                  INNER JOIN lab_items li ON li.icode = n.icode
                  WHERE op.vn = ov.vn AND li.tmlt_code IS NOT NULL AND li.tmlt_code <> ''
                ) THEN 'Y'
                WHEN di.icd10 IS NOT NULL AND di.icd10 <> '' THEN 'Y'
                ELSE ''
              END AS check_codeset,
              di.icd10 AS Code,
              CASE WHEN di.icd10 IS NOT NULL THEN 'Y' ELSE 'N' END AS check_code,
              i.name AS Desc
            FROM ovst ov
            LEFT JOIN patient pt ON ov.hn = pt.hn
            LEFT JOIN ovstdiag di ON ov.vn = di.vn
            LEFT JOIN icd101 i ON di.icd10 = i.code
            WHERE ov.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'}
            ${pttypeCondition}
            AND EXISTS (SELECT 1 FROM opitemrece opx2 WHERE opx2.vn = ov.vn AND opx2.vstdate BETWEEN ${pg ? '$1' : '?'} AND ${pg ? '$2' : '?'} AND opx2.paidst = '02')
            ORDER BY ov.vn, sl
        `;

        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery(true), [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(buildQuery(false), [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('OPDx query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH Endpoints ====================

// จับคู่ VN กับ AN ของวิสิตเดียวกัน
// หน้าตรวจรายคนต้องใช้ เพราะแฟ้มฝั่งผู้ป่วยนอก (OPD/ODX/CHT/DRU...) คีย์ด้วย VN
// ส่วนแฟ้มฝั่งผู้ป่วยใน (IPD/IDX/IOP/IRF) คีย์ด้วย AN และไม่มีแฟ้มไหนถือทั้งสองค่าไว้ด้วยกันเลย
// ครอบคลุมทั้งวิสิตที่เกิดในช่วงวันที่ และการนอนที่จำหน่ายในช่วงวันที่ (วันรับไว้อาจอยู่นอกช่วง)
app.post('/api/get-vn-an-link', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, ids } = req.body;
        const isPg = type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        // ถ้าหน้าเว็บส่งรายการรหัสที่เจอจริงมาให้ ก็จับคู่เฉพาะรหัสเหล่านั้น แม่นกว่าการอิงช่วงวันที่
        // (การนอนหนึ่งครั้งมักเริ่มก่อนช่วงวันที่ที่ค้นหา VN ของมันจึงหลุดกรอบไปได้)
        let idList = null;
        if (Array.isArray(ids) && ids.length) {
            const safe = [...new Set(ids.map(x => String(x == null ? '' : x).trim()))]
                .filter(x => /^[A-Za-z0-9._-]{1,32}$/.test(x))   // กันค่าแปลกปลอมก่อนต่อเป็น SQL
                .slice(0, 20000);
            if (!safe.length) return res.json({ success: true, data: [], count: 0 });
            idList = safe.map(v => `'${v}'`).join(',');
        }
        // ipt เป็นตารางหลักของผู้ป่วยใน มีทั้ง an และ vn ครบทุกแถว จึงใช้เป็นแหล่งจับคู่หลัก
        // เอาทั้งการนอนที่จำหน่ายในช่วง และที่รับไว้ในช่วง (ยังไม่จำหน่ายก็ต้องเจอ)
        // แล้ว union กับ ovst.an เผื่อวิสิตที่มี AN แต่ยังไม่มีแถวใน ipt
        const sql = idList ? `
            SELECT i.an, i.vn, i.hn
            FROM ipt i
            WHERE i.vn IS NOT NULL AND i.vn <> ''
              AND (i.an IN (${idList}) OR i.vn IN (${idList}))
            UNION
            SELECT o.an, o.vn, o.hn
            FROM ovst o
            WHERE o.an IS NOT NULL AND o.an <> ''
              AND (o.an IN (${idList}) OR o.vn IN (${idList}))
        ` : `
            SELECT i.an, i.vn, i.hn
            FROM ipt i
            WHERE i.vn IS NOT NULL AND i.vn <> ''
              AND (i.dchdate BETWEEN ${ph(1)} AND ${ph(2)} OR i.regdate BETWEEN ${ph(3)} AND ${ph(4)})
            UNION
            SELECT o.an, o.vn, o.hn
            FROM ovst o
            WHERE o.an IS NOT NULL AND o.an <> '' AND o.vstdate BETWEEN ${ph(5)} AND ${ph(6)}
        `;
        const params = idList ? [] : [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo];

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            const result = await client.query(sql, params);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            const [r] = await connection.execute(sql, params);
            await connection.end();
            rows = r;
        }
        const data = rows.map(r => ({
            vn: String(r.vn ?? r.VN ?? '').trim(),
            an: String(r.an ?? r.AN ?? '').trim(),
            hn: String(r.hn ?? r.HN ?? '').trim()
        })).filter(r => r.vn && r.an && r.vn !== r.an);
        res.json({ success: true, data, count: data.length });
    } catch (error) {
        console.error('vn-an-link error:', error);
        res.json({ success: false, error: error.message });
    }
});

// แก้ค่าทีละช่องจากหน้าตรวจรายคน — จำกัดตาราง/คอลัมน์/คีย์ที่แก้ได้ไว้ใน whitelist
// ใช้กับข้อมูลระดับวิสิต (ovst, opdscreen, visit_pttype, ipt, patient) ที่ /api/fdh-update-field ไม่ครอบคลุม
const ROW_EDIT_WHITELIST = {
    patient:      { keys: ['hn'],       fields: ['cid', 'birthday', 'sex', 'marrystatus', 'occupation', 'nationality', 'pname', 'fname', 'lname', 'chwpart', 'amppart'] },
    ovst:         { keys: ['vn'],       fields: ['ovstist', 'spclty'] },
    opdscreen:    { keys: ['vn'],       fields: ['temperature', 'bps', 'bpd', 'pulse', 'rr', 'cc'] },
    visit_pttype: { keys: ['vn'],       fields: ['hospmain', 'hospsub', 'auth_code', 'request_funds'] },
    er_regist:    { keys: ['vn'],       fields: ['er_leave_status_id'] },
    ipt:          { keys: ['an'],       fields: ['regdate', 'regtime', 'dchdate', 'dchtime', 'bw'] },
    opitemrece:   { keys: ['hos_guid'], fields: ['qty', 'unitprice', 'cost', 'paidst'] },
    sys_lab_link: { keys: ['lab_items_code'], fields: ['sys_lab_code_id'] },
    lab_order:    { keys: ['lab_order_number', 'lab_items_code'], fields: ['lab_order_result'] },
    ovst_presc_ned: { keys: ['vn', 'icode'], fields: ['presc_reason', 'nhso_authorize_code'] },
    // ตารางหลัก — แก้ครั้งเดียวมีผลทุกวิสิตที่ใช้รหัสนั้น
    nondrugitems: { keys: ['icode'],  fields: ['income_phdb_code', 'nhso_adp_code', 'billcode', 'sks_coverage_price', 'enable_sks_opd', 'name', 'unit'] },
    drugitems:    { keys: ['icode'],  fields: ['did', 'tmt_tp_code', 'units', 'sks_drug_code', 'sks_price'] },
    pttype:       { keys: ['pttype'], fields: ['hipdata_code', 'nhso_code', 'pcode'] },
    spclty:       { keys: ['spclty'], fields: ['provis_code', 'nhso_code'] },
    doctor:       { keys: ['code'],   fields: ['licenseno'] },
    // ข้อมูลวินิจฉัย/หัตถการ/ส่งต่อ ระดับวิสิต
    ovstdiag:     { keys: ['vn', 'icd10'], fields: ['icd10', 'diagtype'] },
    iptdiag:      { keys: ['an', 'icd10'], fields: ['icd10', 'diagtype'] },
    doctor_operation: { keys: ['vn', 'icd9'], fields: ['icd9'] },
    referout:     { keys: ['vn'],     fields: ['referout_type_id', 'refer_type', 'refer_hospcode'] },
    ovst_seq:     { keys: ['vn'],     fields: ['nhso_fee_schedule_list_text'] },
    iptoprt:      { keys: ['an', 'icd9'], fields: ['optime', 'endtime', 'icd9'] }
};

app.post('/api/update-row-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, table, keys, field, value } = req.body;
        const rule = ROW_EDIT_WHITELIST[table];
        if (!rule) return res.json({ success: false, error: `ไม่อนุญาตตาราง: ${table}` });
        if (rule.fields.indexOf(field) === -1) return res.json({ success: false, error: `ไม่อนุญาตฟิลด์: ${field}` });

        const keyCols = Object.keys(keys || {});
        if (!keyCols.length || keyCols.some(k => rule.keys.indexOf(k) === -1)) {
            return res.json({ success: false, error: `คีย์ไม่ถูกต้อง ต้องเป็น: ${rule.keys.join(', ')}` });
        }
        if (keyCols.some(k => keys[k] === undefined || keys[k] === null || String(keys[k]).trim() === '')) {
            return res.json({ success: false, error: 'ค่าคีย์ว่าง บันทึกไม่ได้' });
        }

        const isPg = type === 'postgresql';
        const val = (value === undefined || value === null || String(value).trim() === '') ? null : String(value).trim();
        const params = [val].concat(keyCols.map(k => String(keys[k]).trim()));
        const where = keyCols.map((k, i) => `${k} = ${isPg ? '$' + (i + 2) : '?'}`).join(' AND ');
        const sql = `UPDATE ${table} SET ${field} = ${isPg ? '$1' : '?'} WHERE ${where}`;

        let updated;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(sql, params);
            await client.end();
            updated = r.rowCount;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(sql, params);
            await connection.end();
            updated = r.affectedRows;
        }
        if (!updated) return res.json({ success: false, error: 'ไม่พบแถวที่ตรงกับคีย์ (อาจถูกลบไปแล้ว)' });
        res.json({ success: true, updated });
    } catch (error) {
        console.error('update-row-field error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - Dropdown สิทธิการรักษา
app.post('/api/get-fdh-pttype-list', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const query = `SELECT p.pttype, p.name, p.hipdata_code FROM pttype p WHERE p.isuse='Y' ORDER BY p.pttype`;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 5000 });
            await client.connect();
            const result = await client.query(query);
            await client.end();
            res.json({ success: true, data: result.rows });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 5000 });
            const [rows] = await connection.execute(query);
            await connection.end();
            res.json({ success: true, data: rows });
        }
    } catch (error) {
        console.error('FDH pttype list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - Dropdown กลุ่มสิทธิ (hipdata_code)
app.post('/api/get-fdh-hipdata-groups', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const query = `SELECT p.hipdata_code FROM pttype p WHERE p.isuse='Y' GROUP BY p.hipdata_code ORDER BY p.hipdata_code`;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 5000 });
            await client.connect();
            const result = await client.query(query);
            await client.end();
            res.json({ success: true, data: result.rows });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 5000 });
            const [rows] = await connection.execute(query);
            await connection.end();
            res.json({ success: true, data: rows });
        }
    } catch (error) {
        console.error('FDH hipdata groups error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ECLAIM - Dropdown สิทธิการรักษา
app.post('/api/get-eclaim-pttype-list', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const query = `SELECT p.pttype, p.name FROM pttype p WHERE p.isuse='Y' AND p.hipdata_code IN ('UCS','WEL','LGO','OFC','STP','') ORDER BY p.pttype`;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 5000 });
            await client.connect();
            const result = await client.query(query);
            await client.end();
            res.json({ success: true, data: result.rows });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 5000 });
            const [rows] = await connection.execute(query);
            await connection.end();
            res.json({ success: true, data: rows });
        }
    } catch (error) {
        console.error('ECLAIM pttype list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - INS สิทธิการรักษา
app.post('/api/get-fdh-ins', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, selectedGroups, hipdata_code, includeOpd, includeIpd } = req.body;

        // checkbox OPD/IPD — ไม่ส่งมา/ส่งมาเป็น true = รวมฝั่งนั้นด้วย (ค่าเริ่มต้นเดิมของเมนูนี้คือแสดงทั้งสองฝั่ง)
        const useOpd = includeOpd !== false;
        const useIpd = includeIpd !== false;

        // กลุ่มสิทธิ (hipdata_code) ที่เลือก — ใช้กรอง v.pttype (OPD) และ vp.pttype (IPD)
        let groupCond;
        if (selectedGroups && selectedGroups.length > 0) {
            const list = selectedGroups.map(g => `'${g}'`).join(',');
            groupCond = `hipdata_code IN (${list})`;
        } else {
            groupCond = hipdataFilter(hipdata_code || 'FDH');
        }

        // รหัสสิทธิเฉพาะที่เลือก (vp.pttype) — ถ้าไม่เลือกจะไม่กรองเพิ่ม (แสดงทุกรหัสในกลุ่มที่เลือก)
        const pttypeCond = (selectedPttypes && selectedPttypes.length > 0)
            ? `AND vp.pttype IN (${selectedPttypes.map(p => `'${p}'`).join(',')})`
            : '';

        const isPg = type === 'postgresql';
        const dateOnly = (col) => isPg ? `${col}::date` : `DATE(${col})`;

        // standalone=true เมื่อติ๊กเฉพาะ OPD เพียงฝั่งเดียว (an ว่างไว้ เพราะ AN เป็นของฝั่ง IPD เท่านั้น)
        // standalone=false เมื่อใช้รวมกับ IPD แบบ UNION ALL (คิวรี่เดิม — an = vp.vn ตามเดิม)
        const opdQuery = (ph1, ph2, standalone) => `
            SELECT
              ${dateOnly('v.vstdate')} AS visit_date, CONCAT(pt.pname,pt.fname,' ',pt.lname) AS ptname,
              p.name AS pttype_name,
              pt.hn, p.hipdata_code AS INSCL,
              CASE WHEN p.hipdata_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_INSCL,
              vp.pttype AS SUBTYPE,
              pt.cid,
              CASE WHEN pt.cid IS NOT NULL THEN 'Y' ELSE 'N' END AS check_cid,
              (SELECT hospitalcode FROM opdconfig) AS HCODE,
              vp.expire_date AS DATEEXP,
              vp.hospmain AS HOSPMAIN,
              CASE WHEN vp.hospmain IS NOT NULL AND vp.hospmain<>'' THEN 'Y' ELSE 'N' END AS check_HOSPMAIN,
              vp.hospsub AS HOSPSUB,
              CASE WHEN vp.hospsub IS NOT NULL AND vp.hospsub<>'' THEN 'Y' ELSE 'N' END AS check_HOSPSUB,
              '' AS GOVCODE,
              '' AS GOVNAME,
              vp.auth_code AS PERMITNO,
              CASE WHEN vp.auth_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_PERMITNO,
              '' AS DOCNO,
              '' AS OWNRPID,
              '' AS OWNNAME,
              ${standalone ? "''" : 'vp.vn'} AS an,
              vp.vn AS SEQ,
              p.nhso_code AS SUBINSCL,
              '' AS RELINSCL,
              '1' AS HTYPE
            FROM ovst v
              LEFT OUTER JOIN patient pt ON pt.hn = v.hn
              LEFT OUTER JOIN visit_pttype vp ON vp.vn = v.vn
              LEFT OUTER JOIN pttype p ON p.pttype = vp.pttype
            WHERE v.vstdate BETWEEN ${ph1} AND ${ph2}
              AND v.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${groupCond})
              ${pttypeCond}
        `;

        const ipdQuery = (ph1, ph2) => `
            SELECT
              ${dateOnly('v.dchdate')} AS visit_date, CONCAT(pt.pname,pt.fname,' ',pt.lname) AS ptname,
              p.name AS pttype_name,
              pt.hn, p.hipdata_code AS INSCL,
              CASE WHEN p.hipdata_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_INSCL,
              vp.pttype AS SUBTYPE,
              pt.cid,
              CASE WHEN pt.cid IS NOT NULL THEN 'Y' ELSE 'N' END AS check_cid,
              (SELECT hospitalcode FROM opdconfig) AS HCODE,
              vp.expire_date AS DATEEXP,
              vp.hospmain AS HOSPMAIN,
              CASE WHEN vp.hospmain IS NOT NULL AND vp.hospmain<>'' THEN 'Y' ELSE 'N' END AS check_HOSPMAIN,
              vp.hospsub AS HOSPSUB,
              CASE WHEN vp.hospsub IS NOT NULL AND vp.hospsub<>'' THEN 'Y' ELSE 'N' END AS check_HOSPSUB,
              '' AS GOVCODE,
              '' AS GOVNAME,
              vp.auth_code AS PERMITNO,
              CASE WHEN vp.auth_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_PERMITNO,
              '' AS DOCNO,
              '' AS OWNRPID,
              '' AS OWNNAME,
              vp.an AS an,
              v.vn AS SEQ,
              p.nhso_code AS SUBINSCL,
              '' AS RELINSCL,
              '1' AS HTYPE
            FROM ipt v
              LEFT OUTER JOIN patient pt ON pt.hn = v.hn
              LEFT OUTER JOIN ipt_pttype vp ON vp.an = v.an
              LEFT OUTER JOIN pttype p ON p.pttype = vp.pttype
            WHERE v.dchdate BETWEEN ${ph1} AND ${ph2}
              AND vp.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${groupCond})
              ${pttypeCond}
        `;

        // ถ้าไม่เลือกฝั่งไหนเลย (กรณีผิดปกติ) ให้ถือว่าแสดงทั้งสองฝั่งเหมือนค่าเริ่มต้น
        const includeBothBranches = useOpd === useIpd; // ทั้งคู่ true หรือทั้งคู่ false
        const branchCount = includeBothBranches ? 2 : 1;
        const buildQuery = (ph1, ph2) => {
            if (includeBothBranches) return `${opdQuery(ph1, ph2, false)} UNION ALL ${ipdQuery(ph1, ph2)}`;
            return useOpd ? opdQuery(ph1, ph2, true) : ipdQuery(ph1, ph2);
        };

        // แปลง Date object ของ visit_date ให้เหลือแค่ YYYY-MM-DD (กันไดรเวอร์คืนเวลามาด้วย)
        const normRows = (rows) => rows.map(r => {
            if (r.visit_date instanceof Date) {
                const d = r.visit_date;
                const y = d.getFullYear();
                const m = String(d.getMonth()+1).padStart(2,'0');
                const dd = String(d.getDate()).padStart(2,'0');
                return { ...r, visit_date: `${y}-${m}-${dd}` };
            }
            return r;
        });

        if (isPg) {
            const query = buildQuery('$1', '$2');
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            const data = normRows(result.rows);
            res.json({ success: true, data, count: data.length });
        } else {
            const query = buildQuery('?', '?');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const mysqlParams = branchCount === 2 ? [dateFrom, dateTo, dateFrom, dateTo] : [dateFrom, dateTo];
            const [rows] = await connection.execute(query, mysqlParams);
            await connection.end();
            const data = normRows(rows);
            res.json({ success: true, data, count: data.length });
        }
    } catch (error) {
        console.error('FDH INS query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - PAT ข้อมูลผู้ป่วย
app.post('/api/get-fdh-pat', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code, includeOpd, includeIpd } = req.body;

        // checkbox OPD/IPD — ไม่ส่งมา/ส่งมาเป็น true = รวมฝั่งนั้นด้วย (ค่าเริ่มต้นเดิมของเมนูนี้คือแสดงทั้งสองฝั่ง)
        const useOpd = includeOpd !== false;
        const useIpd = includeIpd !== false;

        const pttypeCondFor = (alias) => {
            const groupCond = `AND ${alias}.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
            if (selectedPttypes && selectedPttypes.length > 0) {
                const list = selectedPttypes.map(p => `'${p}'`).join(',');
                return `${groupCond} AND ${alias}.pttype IN (${list})`;
            }
            return groupCond;
        };

        const patSelectCols = `
                  (SELECT hospitalcode FROM opdconfig LIMIT 1) AS hcode,
                  p.hn,
                  p.chwpart,
                  CASE WHEN (p.chwpart IS NULL OR p.chwpart = '') THEN 'N' ELSE 'Y' END AS check_chwpart,
                  p.amppart,
                  CASE WHEN (p.amppart IS NULL OR p.amppart = '') THEN 'N' ELSE 'Y' END AS check_amppart,
                  p.birthday,
                  CASE WHEN p.birthday IS NULL THEN 'N' ELSE 'Y' END AS check_birthday,
                  p.sex,
                  CASE WHEN (p.sex IS NULL OR p.sex = '') THEN 'N' ELSE 'Y' END AS check_sex,
                  p.marrystatus,
                  CASE WHEN (p.marrystatus IS NULL OR p.marrystatus = '') THEN 'N' ELSE 'Y' END AS check_marrystatus,
                  p.occupation,
                  CASE WHEN (p.occupation IS NULL OR p.occupation = '') THEN 'N' ELSE 'Y' END AS check_occupation,
                  p.nationality,
                  CASE WHEN (p.nationality IS NULL OR p.nationality = '') THEN 'N' ELSE 'Y' END AS check_nationality,
                  p.cid,
                  CASE WHEN (p.cid IS NULL OR p.cid = '') THEN 'N' ELSE 'Y' END AS check_cid,
                  CONCAT(p.fname, ' ', p.lname) AS ptname,
                  CASE WHEN (CONCAT(p.fname, ' ', p.lname) IS NULL OR TRIM(CONCAT(p.fname, ' ', p.lname)) = '') THEN 'N' ELSE 'Y' END AS check_ptname,
                  p.pname,
                  CASE WHEN (p.pname IS NULL OR p.pname = '') THEN 'N' ELSE 'Y' END AS check_pname,
                  p.fname,
                  CASE WHEN (p.fname IS NULL OR p.fname = '') THEN 'N' ELSE 'Y' END AS check_fname,
                  p.lname,
                  CASE WHEN (p.lname IS NULL OR p.lname = '') THEN 'N' ELSE 'Y' END AS check_lname,
                  1 AS idtype
        `;

        const opdQuery = (ph1, ph2) => `
                SELECT ${patSelectCols}
                FROM patient p
                  LEFT OUTER JOIN ovst o ON o.hn = p.hn
                WHERE o.vstdate BETWEEN ${ph1} AND ${ph2}
                ${pttypeCondFor('o')}
        `;

        const ipdQuery = (ph1, ph2) => `
                SELECT ${patSelectCols}
                FROM patient p
                  LEFT OUTER JOIN ipt i ON i.hn = p.hn
                WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
                ${pttypeCondFor('i')}
        `;

        // ถ้าไม่เลือกฝั่งไหนเลย (กรณีผิดปกติ) ให้ถือว่าแสดงทั้งสองฝั่งเหมือนค่าเริ่มต้น
        const includeBothBranches = useOpd === useIpd; // ทั้งคู่ true หรือทั้งคู่ false
        const branchCount = includeBothBranches ? 2 : 1;
        const buildQuery = (ph1, ph2) => {
            if (includeBothBranches) return `${opdQuery(ph1, ph2)} UNION ALL ${ipdQuery(ph1, ph2)}`;
            return useOpd ? opdQuery(ph1, ph2) : ipdQuery(ph1, ph2);
        };

        if (type === 'postgresql') {
            const query = buildQuery('$1', '$2');
            const client = new PgClient({ host, port, user, password, database, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const query = buildQuery('?', '?');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const mysqlParams = branchCount === 2 ? [dateFrom, dateTo, dateFrom, dateTo] : [dateFrom, dateTo];
            const [rows] = await connection.execute(query, mysqlParams);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH PAT query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH OPD ====================
app.post('/api/get-fdh-opd', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ovst.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ovst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const query = `
                SELECT ovst.hn,
                  ovst.spclty AS spclty_code,
                  spclty.provis_code,
                  CASE WHEN (spclty.provis_code IS NULL OR spclty.provis_code = '') THEN 'N' ELSE 'Y' END AS check_clinic,
                  ovst.vstdate,
                  CASE WHEN ovst.vstdate IS NULL THEN 'N' ELSE 'Y' END AS check_dateopd,
                  ovst.vsttime,
                  CASE WHEN ovst.vsttime IS NULL THEN 'N' ELSE 'Y' END AS check_timeopd,
                  ovst.vn,
                  CASE WHEN ovst.vn IS NULL THEN 'N' ELSE 'Y' END AS check_seq,
                  visit_pttype.request_funds,
                  CASE WHEN (visit_pttype.request_funds IS NULL OR visit_pttype.request_funds = '' OR visit_pttype.request_funds = 'N') THEN 'N' ELSE 'Y' END AS check_uuc,
                  opdscreen.cc,
                  CASE WHEN (opdscreen.cc IS NULL OR opdscreen.cc = '') THEN 'N' ELSE 'Y' END AS check_detail,
                  opdscreen.temperature,
                  CASE WHEN opdscreen.temperature IS NULL THEN 'N' ELSE 'Y' END AS check_btemp,
                  opdscreen.bps,
                  CASE WHEN opdscreen.bps IS NULL THEN 'N' ELSE 'Y' END AS check_sbp,
                  opdscreen.bpd,
                  CASE WHEN opdscreen.bpd IS NULL THEN 'N' ELSE 'Y' END AS check_dbp,
                  opdscreen.pulse,
                  CASE WHEN opdscreen.pulse IS NULL THEN 'N' ELSE 'Y' END AS check_pr,
                  opdscreen.rr,
                  CASE WHEN opdscreen.rr IS NULL THEN 'N' ELSE 'Y' END AS check_rr,
                  vs.nhso_fee_schedule_list_text,
                  CASE WHEN vs.nhso_fee_schedule_list_text IS NULL THEN 'N' ELSE 'Y' END AS check_optype,
                  ovst.ovstist,
                  CASE WHEN ovst.ovstist IS NULL THEN 'N' ELSE 'Y' END AS check_typein,
                  er.er_leave_status_id,
                  CASE WHEN er.er_leave_status_id IS NULL THEN 'N' ELSE 'Y' END AS check_typeout
                FROM ovst
                  LEFT JOIN spclty ON spclty.spclty = ovst.spclty
                  LEFT JOIN visit_pttype ON visit_pttype.vn = ovst.vn
                  LEFT JOIN opdscreen ON opdscreen.vn = ovst.vn
                  LEFT JOIN ovst_seq vs ON vs.vn = ovst.vn
                  LEFT JOIN er_regist er ON er.vn = ovst.vn
                WHERE ovst.vstdate BETWEEN $1 AND $2
                ${pttypeCond}
            `;
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const query = `
                SELECT ovst.hn,
                  ovst.spclty AS spclty_code,
                  spclty.provis_code,
                  CASE WHEN (spclty.provis_code IS NULL OR spclty.provis_code = '') THEN 'N' ELSE 'Y' END AS check_clinic,
                  ovst.vstdate,
                  CASE WHEN ovst.vstdate IS NULL THEN 'N' ELSE 'Y' END AS check_dateopd,
                  ovst.vsttime,
                  CASE WHEN ovst.vsttime IS NULL THEN 'N' ELSE 'Y' END AS check_timeopd,
                  ovst.vn,
                  CASE WHEN ovst.vn IS NULL THEN 'N' ELSE 'Y' END AS check_seq,
                  visit_pttype.request_funds,
                  CASE WHEN (visit_pttype.request_funds IS NULL OR visit_pttype.request_funds = '' OR visit_pttype.request_funds = 'N') THEN 'N' ELSE 'Y' END AS check_uuc,
                  opdscreen.cc,
                  CASE WHEN (opdscreen.cc IS NULL OR opdscreen.cc = '') THEN 'N' ELSE 'Y' END AS check_detail,
                  opdscreen.temperature,
                  CASE WHEN opdscreen.temperature IS NULL THEN 'N' ELSE 'Y' END AS check_btemp,
                  opdscreen.bps,
                  CASE WHEN opdscreen.bps IS NULL THEN 'N' ELSE 'Y' END AS check_sbp,
                  opdscreen.bpd,
                  CASE WHEN opdscreen.bpd IS NULL THEN 'N' ELSE 'Y' END AS check_dbp,
                  opdscreen.pulse,
                  CASE WHEN opdscreen.pulse IS NULL THEN 'N' ELSE 'Y' END AS check_pr,
                  opdscreen.rr,
                  CASE WHEN opdscreen.rr IS NULL THEN 'N' ELSE 'Y' END AS check_rr,
                  vs.nhso_fee_schedule_list_text,
                  CASE WHEN vs.nhso_fee_schedule_list_text IS NULL THEN 'N' ELSE 'Y' END AS check_optype,
                  ovst.ovstist,
                  CASE WHEN ovst.ovstist IS NULL THEN 'N' ELSE 'Y' END AS check_typein,
                  er.er_leave_status_id,
                  CASE WHEN er.er_leave_status_id IS NULL THEN 'N' ELSE 'Y' END AS check_typeout
                FROM ovst
                  LEFT JOIN spclty ON spclty.spclty = ovst.spclty
                  LEFT JOIN visit_pttype ON visit_pttype.vn = ovst.vn
                  LEFT JOIN opdscreen ON opdscreen.vn = ovst.vn
                  LEFT JOIN ovst_seq vs ON vs.vn = ovst.vn
                  LEFT JOIN er_regist er ON er.vn = ovst.vn
                WHERE ovst.vstdate BETWEEN ? AND ?
                ${pttypeCond}
            `;
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(query, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH OPD query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH ORF ====================
app.post('/api/get-fdh-orf', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND v.pttype IN (${list})`;
        } else {
            pttypeCond = `AND v.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const queryStr = `
            SELECT
              v.hn,
              v.vstdate AS dateopd,
              ro.refer_hospcode,
              ro.refer_type,
              v.vn,
              v.spclty AS spclty_code,
              ro.referout_type_id,
              CASE WHEN ro.referout_type_id IS NOT NULL THEN 'Y' ELSE 'N' END AS check_referout_type,
              sp.name AS clinic,
              CASE WHEN sp.provis_code IS NOT NULL OR sp.provis_code = '' THEN 'Y' ELSE 'N' END AS check_clinic,
              rn.vn AS referin,
              ro.vn AS referout,
              CASE WHEN rn.vn IS NOT NULL OR ro.vn IS NOT NULL THEN 'Y' ELSE 'N' END AS check_vn
            FROM ovst v
              LEFT OUTER JOIN spclty sp ON sp.spclty = v.spclty
              LEFT OUTER JOIN referout ro ON ro.vn = v.vn
              LEFT OUTER JOIN referin rn ON rn.vn = v.vn
            WHERE v.vstdate BETWEEN ${type === 'postgresql' ? '$1' : '?'} AND ${type === 'postgresql' ? '$2' : '?'}
            ${pttypeCond}
            AND (ro.vn = v.vn OR rn.vn = v.vn)
            ORDER BY v.hn, v.vstdate, ro.refer_hospcode, ro.refer_type
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH ORF query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH ODX ====================
app.post('/api/get-fdh-odx', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND v.pttype IN (${list})`;
        } else {
            pttypeCond = `AND v.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              v.hn,
              v.vstdate,
              o1.doctor AS doctor_code,
              o1.icd10 AS diag,
              CASE WHEN o1.icd10 IS NOT NULL THEN 'Y' ELSE 'N' END AS check_diag,
              v.spclty,
              CASE WHEN sp.provis_code IS NOT NULL OR sp.provis_code = '' THEN 'Y' ELSE 'N' END AS check_clinic,
              o1.diagtype AS dxtype,
              CASE WHEN o1.diagtype <> '' THEN 'Y' ELSE 'N' END AS check_diagtype,
              d.licenseno,
              CASE WHEN d.licenseno <> '' THEN 'Y' ELSE 'N' END AS check_drdx,
              p.cid,
              v.vn
            FROM ovst v
              LEFT OUTER JOIN ovstdiag o1 ON o1.vn = v.vn
              LEFT OUTER JOIN spclty sp ON sp.spclty = v.spclty
              LEFT OUTER JOIN diagtype dx ON dx.diagtype = o1.diagtype
              LEFT OUTER JOIN doctor d ON d.code = o1.doctor
              LEFT OUTER JOIN patient p ON p.hn = v.hn
            WHERE v.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY v.hn, o1.diagtype, o1.diag_no, o1.ovst_diag_id
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH ODX query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH OOP ====================
app.post('/api/get-fdh-oop', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND o.pttype IN (${list})`;
        } else {
            pttypeCond = `AND o.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              v.hn,
              o.vstdate AS dateopd,
              sp.provis_code AS clinic,
              CASE WHEN sp.provis_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_clinic,
              r.vn,
              o.spclty AS spclty_code,
              r.doctor AS doctor_code,
              r.icd9 AS oper,
              CASE WHEN r.icd9 <> '' THEN 'Y' ELSE 'N' END AS check_oper,
              d.licenseno AS dropid,
              CASE WHEN d.licenseno <> '' THEN 'Y' ELSE 'N' END AS check_dropid,
              pt.cid AS person_id,
              r.vn AS seq
            FROM doctor_operation r
              LEFT OUTER JOIN vn_stat v ON v.vn = r.vn
              LEFT OUTER JOIN ovst o ON o.vn = r.vn
              LEFT OUTER JOIN spclty sp ON sp.spclty = o.spclty
              LEFT OUTER JOIN patient pt ON pt.hn = o.hn
              LEFT OUTER JOIN doctor d ON d.code = r.doctor
            WHERE o.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH OOP query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH IRF ====================
app.post('/api/get-fdh-irf', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ip.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ip.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT ip.an,
              r.refer_hospcode AS refer,
              CASE WHEN r.refer_hospcode <> '' THEN 'Y' ELSE 'N' END AS check_refer,
              rn.vn AS referin,
              r.vn AS referout,
              CASE WHEN (rn.vn IS NOT NULL OR r.vn IS NOT NULL) THEN 'Y' ELSE 'N' END AS check_refertype
            FROM ipt ip
              LEFT OUTER JOIN referout r ON r.vn = ip.an
              LEFT OUTER JOIN referin rn ON rn.vn = ip.an
            WHERE ip.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            AND LENGTH(r.vn) > 0
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH IRF query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH IPD ====================
app.post('/api/get-fdh-ipd', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ipt.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ipt.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT ipt.hn,
              ipt.an,
              ipt.vn,
              ipt.regdate,
              CASE WHEN ipt.regdate IS NULL THEN 'N' ELSE 'Y' END AS check_dateadm,
              ipt.regtime,
              CASE WHEN ipt.regtime IS NULL THEN 'N' ELSE 'Y' END AS check_timeadm,
              ipt.dchdate,
              CASE WHEN ipt.dchdate IS NULL THEN 'N' ELSE 'Y' END AS check_datedsc,
              ipt.dchtime,
              CASE WHEN ipt.dchtime IS NULL THEN 'N' ELSE 'Y' END AS check_timedsc,
              dt.name AS dchstts,
              CASE WHEN ipt.dchstts IS NULL THEN 'N' ELSE 'Y' END AS check_dischs,
              dp.name AS dchtype,
              CASE WHEN ipt.dchtype IS NULL THEN 'N' ELSE 'Y' END AS check_discht,
              w.name AS first_ward,
              CASE WHEN ipt.first_ward IS NULL THEN 'N' ELSE 'Y' END AS check_warddsc,
              s.name AS spclty,
              CASE WHEN ipt.spclty IS NULL THEN 'N' ELSE 'Y' END AS check_dept,
              ipt.bw,
              CASE WHEN ipt.bw IS NULL THEN 'N' ELSE 'Y' END AS check_adm_w,
              visit_pttype.request_funds,
              CASE WHEN (visit_pttype.request_funds IS NULL OR visit_pttype.request_funds = '' OR visit_pttype.request_funds = 'N') THEN 'N' ELSE 'Y' END AS check_uuc,
              ip.ipt_type_name,
              CASE WHEN ipt.ipt_type IS NULL THEN 'N' ELSE 'Y' END AS check_svctype
            FROM ipt
              LEFT JOIN ovst ON ovst.an = ipt.an
              LEFT JOIN visit_pttype ON visit_pttype.vn = ovst.vn
              LEFT JOIN dchstts dt ON dt.dchstts = ipt.dchstts
              LEFT JOIN dchtype dp ON dp.dchtype = ipt.dchtype
              LEFT JOIN ward w ON w.ward = ipt.first_ward
              LEFT JOIN spclty s ON s.spclty = ipt.spclty
              LEFT JOIN ipt_type ip ON ip.ipt_type = ipt.ipt_type
            WHERE ipt.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH IPD query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH IOP ====================
app.post('/api/get-fdh-iop', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT (CASE WHEN i.ipt_admit_type_id = '5' THEN CONCAT('ODS', op.an) ELSE op.an END) AS an,
              ot.name AS oper_type,
              op.doctor AS doctor_code,
              op.icd9 AS oper,
              CASE WHEN op.icd9 <> '' THEN 'Y' ELSE 'N' END AS check_icd9,
              op.opdate AS datein,
              CASE WHEN op.opdate IS NOT NULL THEN 'Y' ELSE 'N' END AS check_datein,
              op.optime AS timein,
              CASE WHEN op.optime IS NOT NULL AND op.optime <> '00:00:00' THEN 'Y' ELSE 'N' END AS check_timein,
              op.enddate AS dateout,
              CASE WHEN op.enddate IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dateout,
              op.endtime AS timeout,
              CASE WHEN op.endtime IS NOT NULL AND op.endtime <> '00:00:00' THEN 'Y' ELSE 'N' END AS check_timeout,
              d.licenseno,
              CASE WHEN d.licenseno <> '' THEN 'Y' ELSE 'N' END AS check_licenseno
            FROM iptoprt op
              LEFT OUTER JOIN doctor d ON d.code = op.doctor
              LEFT OUTER JOIN ipt i ON i.an = op.an
              LEFT OUTER JOIN oper_type ot ON ot.oper_type = op.oper_type
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY op.an, op.priority
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH IOP query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH CHT ====================
app.post('/api/get-fdh-cht', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let opdPttypeCond, ipdPttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            opdPttypeCond = `AND v.pttype IN (${list})`;
            ipdPttypeCond = `AND i.pttype IN (${list})`;
        } else {
            opdPttypeCond = `AND v.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
            ipdPttypeCond = `AND i.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT v.hn,
              '' AS an,
              v.vstdate,
              vs.income AS total,
              vs.income,
              CASE WHEN vs.income IS NOT NULL THEN 'Y' ELSE 'N' END AS check_total,
              vs.paid_money AS paid,
              CASE WHEN p1.paidst IN ('01','03') THEN '10' ELSE p1.pcode END AS pttype,
              p.cid AS person_id,
              CASE WHEN p1.paidst IN ('01','03') THEN 'ชำระเงิน' ELSE 'ใช้สิทธิ' END AS check_pttype,
              CASE WHEN v.an <> '' THEN v.an ELSE v.vn END AS seq,
              '' AS opd_memo,
              '' AS invoice_no,
              '' AS invoice_lt
            FROM ovst v
              INNER JOIN patient p ON p.hn = v.hn
              INNER JOIN vn_stat vs ON vs.vn = v.vn
              LEFT JOIN visit_pttype vp ON vp.vn = v.vn AND vp.pttype_number = '1'
              LEFT JOIN pttype p1 ON p1.pttype = vp.pttype
            WHERE v.vstdate BETWEEN ${ph1} AND ${ph2}
            ${opdPttypeCond}

            UNION ALL

            SELECT i.hn,
              CASE WHEN i.ipt_admit_type_id = '5' THEN CONCAT('ODS', i.an) ELSE i.an END AS an,
              i.regdate AS vstdate,
              a.income AS total,
              a.income,
              CASE WHEN a.income IS NOT NULL THEN 'Y' ELSE 'N' END AS check_total,
              a.paid_money AS paid,
              CASE WHEN p1.paidst IN ('01','03') THEN '10' ELSE p1.pcode END AS pttype,
              p.cid AS person_id,
              CASE WHEN p1.paidst IN ('01','03') THEN 'ชำระเงิน' ELSE 'ใช้สิทธิ' END AS check_pttype,
              CASE WHEN i.an <> '' THEN i.an ELSE i.vn END AS seq,
              '' AS opd_memo,
              '' AS invoice_no,
              '' AS invoice_lt
            FROM ipt i
              INNER JOIN patient p ON p.hn = i.hn
              INNER JOIN an_stat a ON a.an = i.an
              LEFT JOIN ipt_pttype ip ON ip.an = i.an AND ip.pttype_number = '1'
              LEFT JOIN pttype p1 ON p1.pttype = ip.pttype
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            ${ipdPttypeCond}
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH CHT query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH CHA ====================
app.post('/api/get-fdh-cha', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let opdPttypeCond, ipdPttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            opdPttypeCond = `AND ovst.pttype IN (${list})`;
            ipdPttypeCond = `AND ipt.pttype IN (${list})`;
        } else {
            opdPttypeCond = `AND ovst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
            ipdPttypeCond = `AND ipt.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT ovst.vn AS vnan,
              ovst.hn,
              pt.pname,
              pt.fname,
              pt.lname,
              ovst.vstdate AS dchdate,
              NULL AS ipt_type,
              pt.cid,
              t.pcode,
              d.chrgitem_code1,
              inc.income AS chrgitem,
              NULL AS ipt_admit_type_id,
              SUM(inc.rcptamt) AS amount
            FROM ovst
              LEFT OUTER JOIN incoth inc ON inc.vn = ovst.vn AND inc.paidst = '02'
              LEFT OUTER JOIN patient pt ON pt.hn = ovst.hn
              LEFT OUTER JOIN income ic ON ic.income = inc.income
              LEFT OUTER JOIN drg_chrgitem d ON d.drg_chrgitem_id = ic.drg_chrgitem_id
              LEFT OUTER JOIN pttype t ON t.pttype = ovst.pttype
            WHERE ovst.vstdate BETWEEN ${ph1} AND ${ph2}
            ${opdPttypeCond}
            GROUP BY ovst.vn, ovst.hn, pt.pname, pt.fname, pt.lname,
              ovst.vstdate, pt.cid, t.pcode, d.chrgitem_code1, inc.income, ovst.an

            UNION ALL

            SELECT ipt.an AS vnan,
              ipt.hn,
              pt.pname,
              pt.fname,
              pt.lname,
              ipt.dchdate,
              ipt.ipt_type,
              pt.cid,
              t.pcode,
              d.chrgitem_code1,
              inc.income AS chrgitem,
              ipt.ipt_admit_type_id,
              SUM(inc.rcptamt) AS amount
            FROM ipt
              LEFT OUTER JOIN incith inc ON inc.an = ipt.an AND inc.paidst = '02'
              LEFT OUTER JOIN income ic ON ic.income = inc.income
              LEFT OUTER JOIN drg_chrgitem d ON d.drg_chrgitem_id = ic.drg_chrgitem_id
              LEFT OUTER JOIN pttype t ON t.pttype = ipt.pttype
              LEFT OUTER JOIN patient pt ON pt.hn = ipt.hn
            WHERE ipt.dchdate BETWEEN ${ph1} AND ${ph2}
            ${ipdPttypeCond}
            GROUP BY ipt.an, ipt.hn, pt.pname, pt.fname, pt.lname,
              ipt.dchdate, ipt.ipt_type, pt.cid, t.pcode, d.chrgitem_code1,
              inc.income, ipt.ipt_admit_type_id

            ORDER BY vnan, chrgitem_code1
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            // PostgreSQL reuses $1/$2 across UNION ALL — only 2 params needed
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            // MySQL ? placeholders are positional — need 4 params for 2 WHERE clauses
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH CHA query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH IDX ====================
app.post('/api/get-fdh-idx', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i2.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i2.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              CASE WHEN i2.ipt_admit_type_id = '5' THEN CONCAT('ODS', i2.an) ELSE i2.an END AS an,
              i1.doctor AS doctor_code,
              i1.icd10 AS diag,
              CASE WHEN i1.icd10 IS NOT NULL THEN 'Y' ELSE 'N' END AS check_diag,
              i1.diagtype AS dxtype,
              CASE WHEN i1.diagtype <> '' THEN 'Y' ELSE 'N' END AS check_diagtype,
              d.licenseno,
              CASE WHEN d.licenseno <> '' THEN 'Y' ELSE 'N' END AS check_licenceno
            FROM ipt i2
              LEFT OUTER JOIN iptdiag i1 ON i1.an = i2.an
              LEFT OUTER JOIN diagtype dx ON dx.diagtype = i1.diagtype
              LEFT OUTER JOIN doctor d ON d.code = i1.doctor
            WHERE i2.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY i2.an, i1.diagtype, i1.diag_no, i1.ipt_diag_id
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH IDX query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH AER ====================
// แฟ้มผู้ป่วยอุบัติเหตุ/ฉุกเฉิน — ตั้งต้นจากวิสิตที่มีการลงทะเบียน ER (er_regist)
// คีย์ของแฟ้มคือ SEQ ซึ่งก็คือ VN ของวิสิตนั้น
app.post('/api/get-fdh-aer', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => "'" + p + "'").join(',');
            pttypeCond = `AND v.pttype IN (${list})`;
        } else {
            pttypeCond = `AND v.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              v.hn,
              v.vn,
              v.vn AS seq,
              v.an,
              v.vstdate AS dateopd,
              v.vsttime AS timeopd,
              p.cid AS person_id,
              CASE WHEN COALESCE(p.cid, '') <> '' THEN 'Y' ELSE 'N' END AS check_person_id,

              -- ประเภทการเจ็บป่วย: 1 ฉุกเฉิน / 2 อุบัติเหตุ / 3 ตรวจทั่วไป / 4 อื่น ๆ
              er.er_pt_type AS aetype,
              ept.name AS aetype_name,
              CASE WHEN er.er_pt_type IS NOT NULL THEN 'Y' ELSE 'N' END AS check_aetype,

              -- ระดับความฉุกเฉิน: ถ้าไม่ได้ระบุ ส่งออกเป็น 3 ตามเกณฑ์ที่ รพ. ใช้
              COALESCE(NULLIF(eet.export_code, ''), CAST(er.er_emergency_type AS VARCHAR), '3') AS emtype,
              eet.name AS emtype_name,
              CASE WHEN er.er_emergency_type IS NOT NULL THEN 'Y' ELSE 'N' END AS check_emtype,

              -- UCAE ต้องออกเป็น N
              COALESCE(NULLIF(ept.ucae, ''), 'N') AS ucae,
              CASE WHEN COALESCE(NULLIF(ept.ucae, ''), 'N') = 'N' THEN 'Y' ELSE 'N' END AS check_ucae,

              -- สภาพแรกรับ และสถานะจำหน่ายจากห้องฉุกเฉิน
              v.ovstist AS aestatus,
              oi.name AS aestatus_name,
              CASE WHEN COALESCE(v.ovstist, '') <> '' THEN 'Y' ELSE 'N' END AS check_aestatus,
              edt.name AS aedisch,
              CASE WHEN er.er_dch_type IS NOT NULL THEN 'Y' ELSE 'N' END AS check_aedisch,

              -- เวลาเข้า-ออกห้องฉุกเฉิน
              er.enter_er_time,
              COALESCE(er.finish_time, er.leave_datetime) AS leave_er_time,
              CASE WHEN er.enter_er_time IS NOT NULL THEN 'Y' ELSE 'N' END AS check_enter_er_time,

              -- การส่งต่อ
              ro.refer_hospcode AS refer,
              v.refer_type,
              CASE WHEN ro.vn IS NULL OR COALESCE(ro.refer_hospcode, '') <> '' THEN 'Y' ELSE 'N' END AS check_refer
            FROM er_regist er
              INNER JOIN ovst v ON v.vn = er.vn
              LEFT  JOIN patient p ON p.hn = v.hn
              LEFT  JOIN er_pt_type ept ON ept.er_pt_type = er.er_pt_type
              LEFT  JOIN er_emergency_type eet ON eet.er_emergency_type = er.er_emergency_type
              LEFT  JOIN er_dch_type edt ON edt.er_dch_type = er.er_dch_type
              LEFT  JOIN ovstist oi ON oi.ovstist = v.ovstist
              LEFT  JOIN referout ro ON ro.vn = v.vn
            WHERE v.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY v.vstdate, v.vn
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH AER query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH ADP ====================
app.post('/api/get-fdh-adp', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND vst.pttype IN (${list})`;
        } else {
            pttypeCond = `AND vst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              (SELECT hospitalcode FROM opdconfig LIMIT 1) AS hcode,
              vst.hn,
              ip.an,
              vst.vn,
              vst.spclty AS clinic,
              v.cid AS person_id,
              vst.vstdate AS date_serv,
              n.nhso_adp_type_id AS adp_type,
              nat.nhso_adp_type_name AS adp_type_name,
              op.icode,
              op.hos_guid,
              n.nhso_adp_code AS adp_code,
              CASE WHEN n.nhso_adp_code IS NOT NULL AND n.nhso_adp_code <> '' THEN 'Y' ELSE 'N' END AS check_adp_code,
              n.name AS adp_name,
              op.qty AS amount,
              CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END AS check_amount,
              op.unitprice AS adp_price,
              CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END AS check_adp_price,
              op.paidst AS use_status,
              SUM(CASE WHEN op.paidst IN ('01','03') THEN op.qty * op.unitprice ELSE 0 END) AS totcopay,
              SUM(CASE WHEN op.paidst IN ('02') THEN op.qty * op.unitprice ELSE 0 END) AS total,
              op.doctor AS provider
            FROM ovst vst
              INNER JOIN opitemrece op ON op.vn = vst.vn AND op.qty > 0 AND op.sum_price > 0 AND op.paidst IN ('01','02','03')
              INNER JOIN nondrugitems n ON n.icode = op.icode AND n.nhso_adp_type_id IS NOT NULL AND n.nhso_adp_type_id <> 0
              LEFT JOIN nhso_adp_type nat ON nat.nhso_adp_type_id = n.nhso_adp_type_id
              LEFT JOIN vn_stat v ON v.vn = vst.vn
              LEFT JOIN ipt ip ON ip.an = vst.an
            WHERE vst.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            GROUP BY
              op.hos_guid, op.icode,
              vst.hn, ip.an, vst.vn, vst.spclty, v.cid, vst.vstdate,
              n.nhso_adp_type_id, nat.nhso_adp_type_name, n.nhso_adp_code, n.name,
              op.qty, op.unitprice, op.paidst, op.doctor
            ORDER BY vst.vn
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH ADP query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH LVD ====================
app.post('/api/get-fdh-lvd', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const query = `
                SELECT
                  hl.ipt_home_leave_id AS seglvd,
                  CASE WHEN hl.ipt_home_leave_id IS NOT NULL THEN 'Y' ELSE 'N' END AS check_seglvd,
                  hl.dch_date,
                  CASE WHEN hl.dch_date IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dch_date,
                  hl.dch_time,
                  CASE WHEN hl.dch_time IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dch_time,
                  hl.reg_date,
                  CASE WHEN hl.reg_date IS NOT NULL THEN 'Y' ELSE 'N' END AS check_reg_date,
                  hl.reg_time,
                  CASE WHEN hl.reg_time IS NOT NULL THEN 'Y' ELSE 'N' END AS check_reg_time,
                  hl.an,
                  p.hn,
                  CONCAT(p.pname, p.fname, ' ', p.lname) AS pt_name,
                  i.regdate,
                  CASE WHEN hl.reg_date IS NOT NULL AND hl.dch_date IS NOT NULL AND (hl.reg_date - hl.dch_date) > 0
                    THEN (hl.reg_date - hl.dch_date)::text ELSE 'N' END AS qty_day,
                  CASE WHEN hl.dch_date IS NOT NULL AND hl.reg_date IS NOT NULL AND (hl.reg_date - hl.dch_date) > 0
                    THEN 'Y' ELSE 'N' END AS check_qty_day
                FROM ipt i
                  LEFT JOIN ipt_home_leave hl ON hl.an = i.an
                  LEFT JOIN patient p ON p.hn = i.hn
                WHERE i.dchdate BETWEEN $1 AND $2
                ${pttypeCond}
                AND hl.an = i.an
                ORDER BY hl.an
            `;
            const result = await client.query(query, [dateFrom, dateTo]);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const query = `
                SELECT
                  hl.ipt_home_leave_id AS seglvd,
                  CASE WHEN hl.ipt_home_leave_id IS NOT NULL THEN 'Y' ELSE 'N' END AS check_seglvd,
                  hl.dch_date,
                  CASE WHEN hl.dch_date IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dch_date,
                  hl.dch_time,
                  CASE WHEN hl.dch_time IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dch_time,
                  hl.reg_date,
                  CASE WHEN hl.reg_date IS NOT NULL THEN 'Y' ELSE 'N' END AS check_reg_date,
                  hl.reg_time,
                  CASE WHEN hl.reg_time IS NOT NULL THEN 'Y' ELSE 'N' END AS check_reg_time,
                  hl.an,
                  p.hn,
                  CONCAT(p.pname, p.fname, ' ', p.lname) AS pt_name,
                  i.regdate,
                  CASE WHEN hl.reg_date IS NOT NULL AND hl.dch_date IS NOT NULL AND DATEDIFF(hl.reg_date, hl.dch_date) > 0
                    THEN CAST(DATEDIFF(hl.reg_date, hl.dch_date) AS CHAR) ELSE 'N' END AS qty_day,
                  CASE WHEN hl.dch_date IS NOT NULL AND hl.reg_date IS NOT NULL AND DATEDIFF(hl.reg_date, hl.dch_date) > 0
                    THEN 'Y' ELSE 'N' END AS check_qty_day
                FROM ipt i
                  LEFT JOIN ipt_home_leave hl ON hl.an = i.an
                  LEFT JOIN patient p ON p.hn = i.hn
                WHERE i.dchdate BETWEEN ? AND ?
                ${pttypeCond}
                AND hl.an = i.an
                ORDER BY hl.an
            `;
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(query, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH LVD query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH DRU ====================
app.post('/api/get-fdh-dru', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND vst.pttype IN (${list})`;
        } else {
            pttypeCond = `AND vst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              (SELECT hospitalcode FROM opdconfig LIMIT 1) AS hcode,
              vst.hn,
              ip.an,
              vst.vn,
              vst.spclty AS clinic,
              v.cid AS person_id,
              vst.vstdate AS date_serv,
              op.icode,
              op.hos_guid,
              di.did,
              CASE WHEN di.did IS NOT NULL THEN 'Y' ELSE 'N' END AS check_did,
              TRIM(CONCAT(di.name, ' ', di.strength, ' ', di.units)) AS didname,
              op.qty AS amount,
              CASE WHEN op.qty IS NOT NULL THEN 'Y' ELSE 'N' END AS check_amount,
              op.unitprice AS drugprice,
              CASE WHEN op.unitprice IS NOT NULL THEN 'Y' ELSE 'N' END AS check_drugprice,
              op.cost AS drugcost,
              CASE WHEN op.cost IS NOT NULL THEN 'Y' ELSE 'N' END AS check_drugcost,
              di.tmt_tp_code AS didstd,
              CASE WHEN di.tmt_tp_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_didstd,
              di.units AS unit,
              CASE WHEN di.units IS NOT NULL THEN 'Y' ELSE 'N' END AS check_unit,
              CONCAT(di.packqty, 'x', di.units) AS unit_pack,
              vst.vn AS seq,
              ned.presc_reason AS drugremark,
              CASE WHEN ned.presc_reason IS NOT NULL THEN 'Y' ELSE 'N' END AS check_drugremark,
              ned.nhso_authorize_code AS pa_no,
              op.paidst AS use_status,
              CASE WHEN op.paidst IS NOT NULL THEN 'Y' ELSE 'N' END AS check_use_status,
              SUM(CASE WHEN op.paidst IN ('01','03') THEN op.qty * op.unitprice ELSE 0 END) AS totcopay,
              SUM(CASE WHEN op.paidst IN ('02') THEN op.qty * op.unitprice ELSE 0 END) AS total,
              op.doctor AS provider
            FROM ovst vst
              LEFT JOIN opitemrece op ON op.vn = vst.vn AND op.qty > 0 AND op.sum_price > 0 AND op.paidst IN ('01','02','03')
              LEFT JOIN drugitems di ON di.icode = op.icode
              LEFT JOIN vn_stat v ON v.vn = vst.vn
              LEFT JOIN ovst_presc_ned ned ON ned.vn = op.vn AND ned.icode = op.icode AND ned.doctor = op.doctor
              LEFT JOIN drugitems_ned_reason_list dl ON dl.claim_control = ned.presc_reason
              LEFT JOIN ipt ip ON ip.an = vst.an
            WHERE vst.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            GROUP BY
              op.hos_guid, op.icode,
              vst.hn, ip.an, vst.vn, vst.spclty, v.cid, vst.vstdate,
              di.did, di.name, di.strength, di.units, op.qty, op.unitprice, op.cost,
              di.tmt_tp_code, di.packqty, ned.presc_reason, ned.nhso_authorize_code,
              op.paidst, op.doctor
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH DRU query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH LABFU ====================
app.post('/api/get-fdh-labfu', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ovst.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ovst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              (SELECT hospitalcode FROM opdconfig LIMIT 1) AS hcode,
              p.hn,
              p.cid,
              CASE WHEN (p.cid IS NULL OR p.cid = '') THEN 'N' ELSE 'Y' END AS check_person_id,
              ovst.vstdate,
              CASE WHEN ovst.vstdate IS NULL THEN 'N' ELSE 'Y' END AS check_dateopd,
              ovst.vn,
              CASE WHEN ovst.vn IS NULL THEN 'N' ELSE 'Y' END AS check_seq,
              li.lab_items_code,
              lo.lab_order_number,
              sll.sys_lab_code_id,
              CASE WHEN sll.sys_lab_code_id IS NULL THEN 'N' ELSE 'Y' END AS check_labtest,
              lo.lab_order_result,
              CASE WHEN lo.lab_order_result IS NULL THEN 'N' ELSE 'Y' END AS check_labresult
            FROM ovst
              LEFT JOIN patient p ON p.hn = ovst.hn
              LEFT JOIN lab_head l ON l.vn = ovst.vn
              LEFT JOIN lab_order lo ON lo.lab_order_number = l.lab_order_number
              LEFT JOIN lab_items li ON li.lab_items_code = lo.lab_items_code
              LEFT JOIN sys_lab_link sll ON sll.lab_items_code = li.lab_items_code
            WHERE ovst.vstdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH LABFU query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH PHDB ====================
app.post('/api/get-fdh-phdb', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;

        let opdPttypeCond, ipdPttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            opdPttypeCond = `AND vst.pttype IN (${list})`;
            ipdPttypeCond = `AND ipt.pttype IN (${list})`;
        } else {
            opdPttypeCond = `AND vst.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
            ipdPttypeCond = `AND ipt.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'FDH')})`;
        }

        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              vst.vstdate AS service_date,
              NULL AS regdate,
              NULL AS dchdate,
              CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS pt_name,
              vst.hn,
              NULL AS an,
              vst.vn,
              di.icode,
              op.pttype,
              op.hos_guid,
              di.income_phdb_code,
              CASE WHEN di.income_phdb_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_income_phdb_code,
              op.qty,
              CASE WHEN op.qty IS NOT NULL AND op.qty > 0 THEN 'Y' ELSE 'N' END AS check_qty,
              op.unitprice,
              CASE WHEN op.unitprice IS NOT NULL AND op.unitprice > 0 THEN 'Y' ELSE 'N' END AS check_unitprice,
              py.hipdata_code,
              CASE WHEN py.hipdata_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_hipdata_code,
              'OPD' AS source_type
            FROM ovst vst
              LEFT JOIN opitemrece op ON op.vn = vst.vn AND op.qty > 0 AND op.sum_price > 0
              LEFT JOIN nondrugitems di ON di.icode = op.icode
              LEFT JOIN pttype py ON py.pttype = op.pttype
              LEFT JOIN patient pt ON pt.hn = vst.hn
            WHERE vst.vstdate BETWEEN ${ph1} AND ${ph2}
            ${opdPttypeCond}

            UNION ALL

            SELECT
              NULL AS service_date,
              ipt.regdate,
              ipt.dchdate,
              CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS pt_name,
              ipt.hn,
              ipt.an,
              ipt.vn,
              di.icode,
              op.pttype,
              op.hos_guid,
              di.income_phdb_code,
              CASE WHEN di.income_phdb_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_income_phdb_code,
              op.qty,
              CASE WHEN op.qty IS NOT NULL AND op.qty > 0 THEN 'Y' ELSE 'N' END AS check_qty,
              op.unitprice,
              CASE WHEN op.unitprice IS NOT NULL AND op.unitprice > 0 THEN 'Y' ELSE 'N' END AS check_unitprice,
              py.hipdata_code,
              CASE WHEN py.hipdata_code IS NOT NULL THEN 'Y' ELSE 'N' END AS check_hipdata_code,
              'IPD' AS source_type
            FROM ipt
              LEFT JOIN opitemrece op ON op.an = ipt.an AND op.qty > 0 AND op.sum_price > 0
              LEFT JOIN nondrugitems di ON di.icode = op.icode
              LEFT JOIN pttype py ON py.pttype = op.pttype
              LEFT JOIN patient pt ON pt.hn = ipt.hn
            WHERE ipt.dchdate BETWEEN ${ph1} AND ${ph2}
            ${ipdPttypeCond}
        `;

        if (type === 'postgresql') {
            const { Client } = require('pg');
            const client = new Client({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            // PostgreSQL: $1/$2 reused across UNION ALL — 2 params only
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const mysql = require('mysql2/promise');
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            // MySQL: positional ? — 4 params for 2 WHERE clauses
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('FDH PHDB query error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== IPN (IPD generic) ====================

// IPN - IPADT (IPD Admit) - reuse get-fdh-ipd logic
app.post('/api/get-ipn-ipadt', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ipt.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ipt.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'OFC')})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT ipt.hn, ipt.an,
              ipt.regdate, CASE WHEN ipt.regdate IS NULL THEN 'N' ELSE 'Y' END AS check_dateadm,
              ipt.regtime, CASE WHEN ipt.regtime IS NULL THEN 'N' ELSE 'Y' END AS check_timeadm,
              ipt.dchdate, CASE WHEN ipt.dchdate IS NULL THEN 'N' ELSE 'Y' END AS check_datedsc,
              ipt.dchtime, CASE WHEN ipt.dchtime IS NULL THEN 'N' ELSE 'Y' END AS check_timedsc,
              dt.name AS dchstts, CASE WHEN ipt.dchstts IS NULL THEN 'N' ELSE 'Y' END AS check_dischs,
              dp.name AS dchtype, CASE WHEN ipt.dchtype IS NULL THEN 'N' ELSE 'Y' END AS check_discht,
              w.name AS first_ward, CASE WHEN ipt.first_ward IS NULL THEN 'N' ELSE 'Y' END AS check_warddsc,
              s.name AS spclty, CASE WHEN ipt.spclty IS NULL THEN 'N' ELSE 'Y' END AS check_dept,
              ipt.bw, CASE WHEN ipt.bw IS NULL THEN 'N' ELSE 'Y' END AS check_adm_w,
              pt.pname, pt.fname, pt.lname, pt.cid
            FROM ipt
              LEFT JOIN dchstts dt ON dt.dchstts = ipt.dchstts
              LEFT JOIN dchtype dp ON dp.dchtype = ipt.dchtype
              LEFT JOIN ward w ON w.ward = ipt.first_ward
              LEFT JOIN spclty s ON s.spclty = ipt.spclty
              LEFT JOIN patient pt ON pt.hn = ipt.hn
            WHERE ipt.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('IPN IPADT error:', error);
        res.json({ success: false, error: error.message });
    }
});

// CIPN - IPADT (ข้าราชการผู้ป่วยใน)
app.post('/api/get-cipn-ipadt', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        const hcode = hipdata_code || 'OFC';
        let pttypeCond = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              i.an, i.hn,
              pc.cardtype AS idtype,
              p.cid AS pidpat,
              p.pname AS title,
              CONCAT(p.fname, ' ', p.lname) AS namepat,
              p.birthday AS dob,
              p.sex,
              p.marrystatus AS marriage,
              p.chwpart AS changwat,
              p.amppart AS amphur,
              p.nationality AS nation,
              i.ipt_type AS admtype,
              (CASE
                WHEN i.ipt_type='1' THEN 'O'
                WHEN i.ipt_type='3' THEN 'B'
                WHEN i.ipt_type='2' THEN 'E'
                ELSE 'O' END) AS admsource,
              (i.regdate+i.regtime) AS dtadm,
              (i.dchdate+i.dchtime) AS dtdisch,
              (ih.dch_date - ih.reg_date) AS leaveday,
              i.dchstts AS dischstat,
              i.dchtype AS dischtype,
              CASE
                WHEN a.age_y = 0 AND a.age_m = 0 AND a.age_d < 28 THEN ROUND(i.bw / 1000.0, 3)
                ELSE ROUND(i.bw / 1000.0, 0)
              END AS admwt,
              i.ward AS dischwward,
              s.nhso_code AS dept
            FROM ipt i
              LEFT JOIN an_stat a ON a.an = i.an
              INNER JOIN patient p ON p.hn = i.hn
              LEFT JOIN ptcardno pc ON pc.hn = p.hn
              LEFT JOIN ward w ON w.ward = i.ward
              LEFT JOIN ipt_home_leave ih ON ih.an = i.an
              LEFT JOIN spclty s ON s.spclty = i.spclty
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            AND i.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND ${hipdataFilter(hcode)})
            ${pttypeCond}
            ORDER BY i.dchdate, i.an
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CIPN IPADT error:', error);
        res.json({ success: false, error: error.message });
    }
});

// CIPN - IPDX (ข้าราชการผู้ป่วยใน การวินิจฉัย)
app.post('/api/get-cipn-ipdx', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        const hcode = hipdata_code || 'OFC';
        let pttypeCond = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              i.dchdate,
              CONCAT(p.pname, p.fname, ' ', p.lname) AS ptname,
              i.an,
              i.hn,
              ROW_NUMBER() OVER (PARTITION BY i.an ORDER BY it.ipt_diag_id) AS sequence,
              it.diagtype AS dxtype,
              'ICD10' AS codesys,
              it.icd10 AS code,
              i1.name AS diagterm,
              d.licenseno AS dr,
              DATE(it.entry_datetime) AS datediag
            FROM ipt i
              LEFT JOIN an_stat a ON a.an = i.an
              INNER JOIN patient p ON p.hn = i.hn
              LEFT JOIN iptdiag it ON it.an = i.an
              LEFT JOIN icd101 i1 ON i1.code = it.icd10
              LEFT JOIN doctor d ON d.code = it.doctor
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            AND i.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND ${hipdataFilter(hcode)})
            ${pttypeCond}
            ORDER BY i.dchdate, i.an
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CIPN IPDX error:', error);
        res.json({ success: false, error: error.message });
    }
});

// CIPN - IPOp (ข้าราชการผู้ป่วยใน หัตถการ)
app.post('/api/get-cipn-ipop', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        const hcode = hipdata_code || 'OFC';
        let pttypeCond = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              i.dchdate,
              CONCAT(p.pname, p.fname, ' ', p.lname) AS ptname,
              i.an,
              i.hn,
              ROW_NUMBER() OVER (PARTITION BY io.an ORDER BY io.iptoprt_id) AS sequence,
              'ICD9CM' AS codesys,
              io.icd9 AS code,
              ic.name AS procterm,
              d.licenseno AS dr,
              io.opdate AS datein,
              io.enddate AS dateout,
              CONCAT('xxxx:', w.name) AS location
            FROM iptoprt io
              LEFT JOIN ipt i ON io.an = i.an
              LEFT JOIN patient p ON i.hn = p.hn
              LEFT JOIN doctor d ON io.doctor = d.code
              LEFT JOIN ward w ON i.ward = w.ward
              LEFT JOIN icd9cm1 ic ON ic.code = io.icd9
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            AND i.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND ${hipdataFilter(hcode)})
            ${pttypeCond}
            ORDER BY i.dchdate, i.an, sequence
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CIPN IPOp error:', error);
        res.json({ success: false, error: error.message });
    }
});

// CIPN - Invoices (ข้าราชการผู้ป่วยใน ใบแจ้งหนี้)
app.post('/api/get-cipn-invoices', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        const hcode = hipdata_code || 'OFC';
        let pttypeCond = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              i.dchdate,
              CONCAT(p.fname, ' ', p.lname) AS ptname,
              i.an, i.hn,
              rd.total_amount AS invoice,
              rd.debt_id AS invnumber,
              rd.debt_date AS invdt,
              COUNT(opi.icode) AS bllitem,
              rd.discount_amount AS invadddiscount,
              (SELECT SUM(op.sum_price - op.discount)
               FROM opitemrece op
               LEFT JOIN nondrugitems_sks_bc nb ON nb.icode = op.icode
               WHERE op.an = i.an AND nb.claim_cat = 'D') AS drgcharge,
              (SELECT SUM(op.sum_price - op.discount)
               FROM opitemrece op
               LEFT JOIN nondrugitems_sks_bc nb ON nb.icode = op.icode
               WHERE op.an = i.an AND nb.claim_cat = 'T') AS xdrgclaim
            FROM ipt i
              INNER JOIN patient p ON p.hn = i.hn
              LEFT OUTER JOIN rcpt_debt rd ON rd.vn = i.an
              INNER JOIN pttype ptt ON ptt.pttype = rd.pttype
              LEFT OUTER JOIN opitemrece opi ON opi.an = rd.vn
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            AND i.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND ${hipdataFilter(hcode)})
            ${pttypeCond}
            AND rd.total_amount > 0
            GROUP BY i.dchdate, ptname, i.an, i.hn, rd.vn, rd.total_amount, rd.debt_id, rd.debt_date, rd.discount_amount
            ORDER BY i.dchdate
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CIPN Invoices error:', error);
        res.json({ success: false, error: error.message });
    }
});

// CIPN - BillItems (ข้าราชการผู้ป่วยใน รายการในบิล)
app.post('/api/get-cipn-billitems', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        const hcode = hipdata_code || 'OFC';
        let pttypeCond = '';
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT
              i.dchdate,
              CONCAT(p.fname, ' ', p.lname) AS ptname,
              i.an, i.hn,
              ROW_NUMBER() OVER (ORDER BY op.an) AS sequence,
              op.rxdate AS servdate,
              op.income AS billgr,
              op.icode AS lccode,
              op.income,
              (CASE WHEN op.income IN ('03','04','17') THEN CONCAT(d.name, ' ', d.strength, ' ', d.units)
                    ELSE CONCAT(nd.name, ' (', nd.unit, ')') END) AS descript,
              op.qty,
              op.unitprice AS unitprice,
              (op.qty * op.unitprice) AS chargeamt,
              (op.sum_price - op.discount) AS discount,
              'Null' AS procedureseq,
              'Null' AS diagnosisseq,
              'CS' AS claimsys,
              ns.income AS billgrcs,
              (CASE WHEN op.income IN ('03','04','17') THEN d.sks_drug_code ELSE nd.billcode END) AS cscode,
              'Null' AS codesys,
              'Null' AS stdcode,
              ns.claim_cat AS claimcat,
              ns.rev_date AS daterev,
              'Null' AS claimup,
              'Null' AS claimamt
            FROM ipt i
              INNER JOIN patient p ON p.hn = i.hn
              INNER JOIN opitemrece op ON op.an = i.an
              INNER JOIN s_drugitems s ON s.icode = op.icode
              LEFT JOIN nondrugitems nd ON nd.icode = s.icode
              LEFT JOIN drugitems d ON d.icode = s.icode
              LEFT JOIN nondrugitems_sks_bc ns ON ns.icode = nd.icode
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            AND i.pttype IN (SELECT pttype FROM pttype WHERE isuse = 'Y' AND ${hipdataFilter(hcode)})
            ${pttypeCond}
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('CIPN BillItems error:', error);
        res.json({ success: false, error: error.message });
    }
});

// IPN - IPDX (IPD Diagnosis)
app.post('/api/get-ipn-ipdx', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i2.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i2.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'OFC')})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT i2.hn, i2.an,
              i1.doctor AS doctor_code,
              i1.icd10 AS diag, CASE WHEN i1.icd10 IS NOT NULL THEN 'Y' ELSE 'N' END AS check_diag,
              i1.diagtype AS dxtype, CASE WHEN (i1.diagtype IS NOT NULL AND i1.diagtype <> '') THEN 'Y' ELSE 'N' END AS check_diagtype,
              d.licenseno, CASE WHEN (d.licenseno IS NOT NULL AND d.licenseno <> '') THEN 'Y' ELSE 'N' END AS check_licenseno
            FROM ipt i2
              LEFT OUTER JOIN iptdiag i1 ON i1.an = i2.an
              LEFT OUTER JOIN diagtype dx ON dx.diagtype = i1.diagtype
              LEFT OUTER JOIN doctor d ON d.code = i1.doctor
            WHERE i2.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY i2.an, i1.diagtype, i1.diag_no
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('IPN IPDX error:', error);
        res.json({ success: false, error: error.message });
    }
});

// IPN - IPOp (IPD Operations)
app.post('/api/get-ipn-ipop', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'OFC')})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT i.hn, op.an,
              ot.name AS oper_type,
              op.doctor AS doctor_code,
              op.icd9 AS oper, CASE WHEN (op.icd9 IS NOT NULL AND op.icd9 <> '') THEN 'Y' ELSE 'N' END AS check_icd9,
              op.opdate AS datein, CASE WHEN op.opdate IS NOT NULL THEN 'Y' ELSE 'N' END AS check_datein,
              op.optime AS timein, CASE WHEN (op.optime IS NOT NULL AND op.optime <> '00:00:00') THEN 'Y' ELSE 'N' END AS check_timein,
              op.enddate AS dateout, CASE WHEN op.enddate IS NOT NULL THEN 'Y' ELSE 'N' END AS check_dateout,
              op.endtime AS timeout, CASE WHEN (op.endtime IS NOT NULL AND op.endtime <> '00:00:00') THEN 'Y' ELSE 'N' END AS check_timeout,
              d.licenseno, CASE WHEN (d.licenseno IS NOT NULL AND d.licenseno <> '') THEN 'Y' ELSE 'N' END AS check_licenseno
            FROM iptoprt op
              LEFT OUTER JOIN doctor d ON d.code = op.doctor
              LEFT OUTER JOIN ipt i ON i.an = op.an
              LEFT OUTER JOIN oper_type ot ON ot.oper_type = op.oper_type
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY op.an, op.priority
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('IPN IPOp error:', error);
        res.json({ success: false, error: error.message });
    }
});

// IPN - Invoices (IPD billing summary)
app.post('/api/get-ipn-invoices', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND i.pttype IN (${list})`;
        } else {
            pttypeCond = `AND i.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'OFC')})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT i.hn, i.an,
              i.regdate, i.dchdate,
              p.cid,
              CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS ptname,
              a.income AS total, CASE WHEN a.income IS NOT NULL THEN 'Y' ELSE 'N' END AS check_total,
              a.paid_money AS paid,
              p1.pcode AS pttype_code,
              i.an AS seq
            FROM ipt i
              INNER JOIN patient pt ON pt.hn = i.hn
              LEFT JOIN an_stat a ON a.an = i.an
              LEFT JOIN ipt_pttype ip ON ip.an = i.an AND ip.pttype_number = '1'
              LEFT JOIN pttype p1 ON p1.pttype = ip.pttype
              LEFT JOIN patient p ON p.hn = i.hn
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            ORDER BY i.an
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('IPN Invoices error:', error);
        res.json({ success: false, error: error.message });
    }
});

// IPN - BillItems (IPD billing detail)
app.post('/api/get-ipn-billitems', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes, hipdata_code } = req.body;
        let pttypeCond;
        if (selectedPttypes && selectedPttypes.length > 0) {
            const list = selectedPttypes.map(p => `'${p}'`).join(',');
            pttypeCond = `AND ipt.pttype IN (${list})`;
        } else {
            pttypeCond = `AND ipt.pttype IN (SELECT p.pttype FROM pttype p WHERE p.isuse='Y' AND ${hipdataFilter(hipdata_code || 'OFC')})`;
        }
        const ph1 = type === 'postgresql' ? '$1' : '?';
        const ph2 = type === 'postgresql' ? '$2' : '?';
        const queryStr = `
            SELECT ipt.an, ipt.hn,
              CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS ptname,
              ipt.dchdate,
              t.pcode AS pttype_code,
              d.chrgitem_code1,
              inc.income AS chrgitem, CASE WHEN inc.income IS NOT NULL THEN 'Y' ELSE 'N' END AS check_chrgitem,
              SUM(inc.rcptamt) AS amount, CASE WHEN SUM(inc.rcptamt) > 0 THEN 'Y' ELSE 'N' END AS check_amount
            FROM ipt
              LEFT OUTER JOIN incith inc ON inc.an = ipt.an AND inc.paidst = '02'
              LEFT OUTER JOIN income ic ON ic.income = inc.income
              LEFT OUTER JOIN drg_chrgitem d ON d.drg_chrgitem_id = ic.drg_chrgitem_id
              LEFT OUTER JOIN pttype t ON t.pttype = ipt.pttype
              LEFT OUTER JOIN patient pt ON pt.hn = ipt.hn
            WHERE ipt.dchdate BETWEEN ${ph1} AND ${ph2}
            ${pttypeCond}
            GROUP BY ipt.an, ipt.hn, pt.pname, pt.fname, pt.lname,
              ipt.dchdate, t.pcode, d.chrgitem_code1, inc.income
            ORDER BY ipt.an, d.chrgitem_code1
        `;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await pgQueryLong(client, queryStr, [dateFrom, dateTo], 180000);
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(queryStr, [dateFrom, dateTo]);
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('IPN BillItems error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== Login ====================
// crypto ประกาศไว้บนสุดของไฟล์แล้ว (security layer)

app.post('/api/login', async (req, res) => {
    try {
        const { host, port, database, user, password, type, loginUser, loginPass } = req.body;
        if (!loginUser || !loginPass) return res.json({ success: false, error: 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน' });

        const md5 = str => crypto.createHash('md5').update(str).digest('hex');
        const hashedPass = md5(loginPass);

        // Step 1: ดึง row ของ username นั้น (ไม่กรอง password ก่อน เพื่อ compare เอง)
        const buildFetchUser = (pg) => pg
            ? `SELECT officer_login_name, officer_login_password_md5, officer_name FROM officer WHERE LOWER(officer_login_name) = LOWER($1) LIMIT 1`
            : `SELECT officer_login_name, officer_login_password_md5, officer_name FROM officer WHERE LOWER(officer_login_name) = LOWER(?) LIMIT 1`;

        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 8000 });
            await client.connect();
            const result = await client.query(buildFetchUser(true), [loginUser]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 8000 });
            const [r] = await connection.execute(buildFetchUser(false), [loginUser]);
            await connection.end();
            rows = r;
        }

        if (rows.length === 0) {
            return res.json({ success: false, error: 'ไม่พบชื่อผู้ใช้นี้ในระบบ' });
        }

        // Step 2: เปรียบเทียบ hash (case-insensitive รองรับทั้ง upper/lower)
        const storedHash = (rows[0].officer_login_password_md5 || '').toLowerCase();
        const inputHash  = hashedPass.toLowerCase();

        if (storedHash !== inputHash) {
            return res.json({ success: false, error: 'รหัสผ่านไม่ถูกต้อง' });
        }

        const displayName = rows[0].officer_name || rows[0].officer_login_name;
        res.json({ success: true, username: rows[0].officer_login_name, name: displayName });

    } catch (error) {
        console.error('Login error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== Basic Data Endpoints (CSOP / ข้อมูลพื้นฐาน) ====================

async function runBasicQuery(req, res, buildQuery, label) {
    try {
        const { host, port, database, user, password, type } = req.body;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery(true));
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(buildQuery(false));
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error(`${label} error:`, error);
        res.json({ success: false, error: error.message });
    }
}

// 1. บุคลากรทางการแพทย์
app.post('/api/get-basic-doctor', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;

        const ensurePositionCheck = async (client, isPg) => {
            if (isPg) {
                await client.query(`
                    CREATE TABLE IF NOT EXISTS position_check (
                        position_check_id SERIAL      NOT NULL,
                        position_id       INTEGER      NOT NULL,
                        position_name     VARCHAR(200) NOT NULL,
                        CONSTRAINT pk_position_check PRIMARY KEY (position_check_id)
                    )
                `);
                await client.query(`
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_position_check_id
                    ON position_check USING BTREE (position_check_id)
                `);
            } else {
                await client.execute(`
                    CREATE TABLE IF NOT EXISTS \`position_check\` (
                        \`position_check_id\` INT NOT NULL AUTO_INCREMENT,
                        \`position_id\`       INT NOT NULL,
                        \`position_name\`     VARCHAR(200) NOT NULL,
                        PRIMARY KEY (\`position_check_id\`),
                        UNIQUE INDEX \`idx_position_check_id\` (\`position_check_id\`) USING BTREE
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
            }
        };

        const buildQuery = () => `
            SELECT position_id, p_name, licenseno,
            CASE WHEN (licenseno_check1 = 'Y' OR licenseno LIKE '-99999%') AND licenseno_check2 = 'Y' THEN 'Y' ELSE 'N' END AS licenseno_check,
            CASE WHEN licenseno_check2 = 'Y' OR licenseno LIKE '-99999%' THEN 'Y' ELSE 'N' END AS licenseno_check2,
            code, name AS d_name, cid,
            cid_check, pname,
            CASE WHEN (pname = '' OR pname IS NULL OR pname NOT IN (SELECT name FROM pname)) THEN 'N' ELSE 'Y' END AS pname_check,
            fname, lname
            FROM (
                SELECT d.position_id, d.licenseno, p.name AS p_name,
                CASE WHEN d.position_id NOT IN (SELECT position_id FROM position_check) THEN 'Y'
                    WHEN (d.licenseno LIKE 'พ%' OR d.licenseno LIKE 'ว%' OR d.licenseno LIKE 'ภ%' OR d.licenseno LIKE 'ท%' OR d.licenseno LIKE '-%') THEN 'Y'
                    ELSE 'N' END AS licenseno_check1,
                CASE WHEN d.position_id IN (SELECT position_id FROM position_check)
                    AND (d.licenseno LIKE 'พ.%' OR d.licenseno LIKE 'ว.%' OR d.licenseno LIKE 'ภ.%' OR d.licenseno LIKE 'ท.%' OR d.licenseno LIKE 'ก%' OR d.licenseno LIKE 'พป%' OR d.licenseno LIKE 'พทน%') THEN 'N'
                    ELSE 'Y' END AS licenseno_check2,
                d.code, d.name, d.cid,
                CASE WHEN (d.cid = '' OR d.cid IS NULL OR LENGTH(d.cid) <> 13) THEN 'N' ELSE 'Y' END AS cid_check,
                d.pname, d.fname, d.lname
                FROM doctor d
                LEFT OUTER JOIN doctor_position p ON p.id = d.position_id
                WHERE d.active = 'Y'
                AND d.name NOT LIKE '%BMS%' AND d.name NOT LIKE '%bms%'
            ) tt
            ORDER BY position_id, d_name
        `;

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await ensurePositionCheck(client, true);
            const result = await client.query(buildQuery());
            await client.end();
            res.json({ success: true, data: result.rows, count: result.rows.length });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await ensurePositionCheck(connection, false);
            const [rows] = await connection.execute(buildQuery());
            await connection.end();
            res.json({ success: true, data: rows, count: rows.length });
        }
    } catch (error) {
        console.error('BasicDoctor error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 1b. ดึงรายการตำแหน่งสำหรับ dropdown
app.post('/api/get-doctor-positions', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const query = 'SELECT id, name FROM doctor_position ORDER BY name';
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(query);
            await client.end();
            res.json({ success: true, data: result.rows });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [rows] = await connection.execute(query);
            await connection.end();
            res.json({ success: true, data: rows });
        }
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// 1c. อัปเดตข้อมูลแพทย์รายฟิลด์
app.post('/api/update-doctor-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, code, field, value } = req.body;
        const allowed = {
            position_id: 'position_id',
            licenseno: 'licenseno',
            cid: 'cid',
            d_name: 'name',
            pname: 'pname',
            fname: 'fname',
            lname: 'lname'
        };
        const dbField = allowed[field];
        if (!dbField) return res.json({ success: false, error: 'ฟิลด์ไม่ถูกต้อง' });

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE doctor SET ${dbField} = $1 WHERE code = $2`, [value, code]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE doctor SET \`${dbField}\` = ? WHERE code = ?`, [value, code]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// 2. สิทธิการรักษา
app.post('/api/get-basic-pttype', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';

        // ใช้ ILIKE สำหรับ PostgreSQL (case-insensitive), LIKE สำหรับ MySQL
        const likeOp = isPg ? 'ILIKE' : 'LIKE';

        const buildQuery = () => `
            SELECT p.pttype,
            p.name AS pttype_name,
            p.pcode,
            p.hipdata_code,
            p.nhso_code AS inscl,
            p.grouper_version AS drg_group,
            (CASE WHEN p.grouper_version='6' THEN 'Y' ELSE 'N' END) AS drg_group_check,
            p.print_presc_ned,
            (CASE WHEN p.print_presc_ned='Y' THEN 'Y' ELSE 'N' END) AS print_presc_ned_check,
            p.sks_benefit_plan_type_id,
            st.sks_benefit_plan_type_name,
            (CASE WHEN CAST(p.sks_benefit_plan_type_id AS VARCHAR)='2' THEN 'Y' ELSE 'N' END) AS sks_benefit_plan_type_id_check,
            st.sks_code,
            p.pttype_upp_type_id,
            pt.pttype_upp_type_name,
            (CASE WHEN CAST(p.pttype_upp_type_id AS VARCHAR)='1' THEN 'Y' ELSE 'N' END) AS pttype_upp_type_id_check,
            p.finance_round_money,
            (CASE WHEN p.finance_round_money='Y' THEN 'N' ELSE 'Y' END) AS finance_round_money_check,
            p.inc_round_money,
            (CASE WHEN p.inc_round_money='Y' THEN 'N' ELSE 'Y' END) AS inc_round_money_check,
            p.round_money,
            (CASE WHEN p.round_money='Y' THEN 'N' ELSE 'Y' END) AS round_money_check
            FROM pttype p
            LEFT OUTER JOIN sks_benefit_plan_type st ON st.sks_benefit_plan_type_id = p.sks_benefit_plan_type_id
            LEFT OUTER JOIN pttype_upp_type pt ON pt.pttype_upp_type_id = p.pttype_upp_type_id
            WHERE p.isuse = 'Y'
            AND p.hipdata_code = 'OFC'
            AND p.paidst = '02'
            AND p.nhso_code ${likeOp} 'O%'
            ORDER BY p.pttype
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }

        // Debug: log columns from first row to console
        if (rows.length > 0) {
            console.log('[pttype] columns:', Object.keys(rows[0]));
            console.log('[pttype] first row:', rows[0]);
        } else {
            console.log('[pttype] query returned 0 rows');
        }

        // Normalize: แปลง column names เป็น lowercase เผื่อ database return mixed case
        const normalized = rows.map(r => {
            const obj = {};
            Object.keys(r).forEach(k => { obj[k.toLowerCase()] = r[k]; });
            return obj;
        });

        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicPttype error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 2b. Dropdown: pcode list
app.post('/api/get-pcode-list', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT p.pcode, p.name FROM pcode p ORDER BY p.pcode`, 'PcodeList');
});

// 2c. Dropdown: nhso_inscl_code list
app.post('/api/get-nhso-inscl-list', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT inscl_code, inscl_name FROM nhso_inscl_code ORDER BY inscl_code`, 'NhsoInsclList');
});

// 2d. Dropdown: sks_benefit_plan_type list
app.post('/api/get-sks-benefit-plan-list', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT sks_benefit_plan_type_id, sks_benefit_plan_type_name FROM sks_benefit_plan_type ORDER BY sks_benefit_plan_type_id`, 'SksBenefitList');
});

// 2e. Dropdown: pttype_upp_type list
app.post('/api/get-pttype-upp-type-list', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT pttype_upp_type_id, pttype_upp_type_name FROM pttype_upp_type ORDER BY pttype_upp_type_id`, 'PttypeUppTypeList');
});

// 2g. สิทธิการรักษา SSOP
app.post('/api/get-basic-pttype-ssop', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const likeOp = isPg ? 'ILIKE' : 'LIKE';
        const buildQuery = () => `
            SELECT p.pttype, p.name AS pttype_name, p.pcode, p.hipdata_code,
            p.nhso_code AS inscl, p.grouper_version AS drg_group,
            (CASE WHEN p.grouper_version='6' THEN 'Y' ELSE 'N' END) AS drg_group_check,
            p.print_presc_ned,
            (CASE WHEN p.print_presc_ned='Y' THEN 'Y' ELSE 'N' END) AS print_presc_ned_check,
            p.sks_benefit_plan_type_id, st.sks_benefit_plan_type_name,
            (CASE WHEN CAST(p.sks_benefit_plan_type_id AS VARCHAR) IN ('4','8') THEN 'Y' ELSE 'N' END) AS sks_benefit_plan_type_id_check,
            st.sks_code, p.pttype_upp_type_id, pt.pttype_upp_type_name,
            (CASE WHEN CAST(p.pttype_upp_type_id AS VARCHAR) IN ('7','8','9','10') THEN 'Y' ELSE 'N' END) AS pttype_upp_type_id_check,
            p.finance_round_money,
            (CASE WHEN p.finance_round_money='Y' THEN 'N' ELSE 'Y' END) AS finance_round_money_check,
            p.inc_round_money,
            (CASE WHEN p.inc_round_money='Y' THEN 'N' ELSE 'Y' END) AS inc_round_money_check,
            p.round_money,
            (CASE WHEN p.round_money='Y' THEN 'N' ELSE 'Y' END) AS round_money_check
            FROM pttype p
            LEFT OUTER JOIN sks_benefit_plan_type st ON st.sks_benefit_plan_type_id = p.sks_benefit_plan_type_id
            LEFT OUTER JOIN pttype_upp_type pt ON pt.pttype_upp_type_id = p.pttype_upp_type_id
            WHERE p.isuse = 'Y' AND p.hipdata_code = 'SSS' AND p.paidst = '02' AND p.nhso_code ${likeOp} 'S%'
            ORDER BY p.pttype
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicPttypeSSOP error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 2f. Update pttype field
app.post('/api/update-pttype-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, pttype, field, value } = req.body;
        const allowed = {
            pttype_name: 'name',
            pcode:       'pcode',
            hipdata_code:'hipdata_code',
            inscl:       'nhso_code',
            drg_group:   'grouper_version',
            print_presc_ned: 'print_presc_ned',
            sks_benefit_plan_type_id: 'sks_benefit_plan_type_id',
            pttype_upp_type_id:       'pttype_upp_type_id',
            finance_round_money: 'finance_round_money',
            inc_round_money:     'inc_round_money',
            round_money:         'round_money'
        };
        // Y/N fields ที่ DB เก็บแค่ 1 ตัวอักษร
        const ynFields = new Set(['print_presc_ned', 'finance_round_money', 'inc_round_money', 'round_money']);

        const dbField = allowed[field];
        if (!dbField) return res.json({ success: false, error: 'ฟิลด์ไม่ถูกต้อง' });

        // trim whitespace/newline เสมอ; Y/N fields ตัดเหลือแค่ 1 char
        let cleanValue = (value ?? '').toString().trim();
        if (ynFields.has(field) && cleanValue.length > 1) {
            cleanValue = cleanValue.charAt(0).toUpperCase();
        }

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE pttype SET ${dbField} = $1 WHERE pttype = $2`, [cleanValue, pttype]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE pttype SET \`${dbField}\` = ? WHERE pttype = ?`, [cleanValue, pttype]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        const { field, value } = req.body;
        const msg = error.message.includes('too long')
            ? `ฟิลด์ "${field}" (ค่า: "${(value??'').toString().trim()}") ${error.message}`
            : error.message;
        res.json({ success: false, error: msg });
    }
});

// 3. หมวดค่ารักษาพยาบาล
app.post('/api/get-basic-income-category', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT i.income, i.name AS income_name,
            i.group2,
            i2.group_name AS income_group2,
            (CASE WHEN i.group2 IS NULL THEN 'N' ELSE 'Y' END) AS income_group2_check,
            i.drg_group, dg.drg_group_name,
            i.income_sss_group_code, irs.name AS sss_name,
            i.std_group, isg.name AS sks_opd,
            i.income_csmbs_code, ic.income_csmbs_name AS sks_ipd,
            i.nk2_group AS nk2_group_code, ink.name AS nk2_group,
            i.drg_chrgitem_id, dc.drg_chrgitem_name AS eclaim,
            i.rvsp_group, irg.rvsp_name
            FROM income i
            LEFT OUTER JOIN income_report2 i2 ON i2.group_id = i.group2
            LEFT OUTER JOIN drg_group dg ON dg.drg_group = i.drg_group
            LEFT OUTER JOIN income_report_sss irs ON irs.code = i.income_sss_group_code
            LEFT OUTER JOIN income_std_group isg ON isg.std_group = i.std_group
            LEFT OUTER JOIN income_csmbs ic ON ic.income_csmbs_code = i.income_csmbs_code
            LEFT OUTER JOIN income_nk2 ink ON ink.nk2_group = i.nk2_group
            LEFT OUTER JOIN drg_chrgitem dc ON dc.drg_chrgitem_id = i.drg_chrgitem_id
            LEFT OUTER JOIN income_rvsp_group irg ON irg.rvsp_group = i.rvsp_group
            ORDER BY i.income
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicIncomeCategory error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 3b. Dropdown lists สำหรับ income_cat
app.post('/api/get-income-report2-list',    (req, res) => runBasicQuery(req, res, () => `SELECT group_id, group_name FROM income_report2 ORDER BY group_id`, 'IncomeReport2List'));
app.post('/api/get-drg-group-list',         (req, res) => runBasicQuery(req, res, () => `SELECT drg_group, drg_group_name FROM drg_group ORDER BY drg_group`, 'DrgGroupList'));
app.post('/api/get-income-sss-list',        (req, res) => runBasicQuery(req, res, () => `SELECT code, name FROM income_report_sss ORDER BY code`, 'IncomeSssList'));
app.post('/api/get-income-std-group-list',  (req, res) => runBasicQuery(req, res, () => `SELECT std_group, name FROM income_std_group ORDER BY std_group`, 'IncomeStdGroupList'));
app.post('/api/get-income-csmbs-list',      (req, res) => runBasicQuery(req, res, () => `SELECT income_csmbs_code, income_csmbs_name FROM income_csmbs ORDER BY income_csmbs_code`, 'IncomeCsmbsList'));
app.post('/api/get-income-nk2-list',        (req, res) => runBasicQuery(req, res, () => `SELECT nk2_group, name FROM income_nk2 ORDER BY nk2_group`, 'IncomeNk2List'));
app.post('/api/get-drg-chrgitem-list',      (req, res) => runBasicQuery(req, res, () => `SELECT drg_chrgitem_id, drg_chrgitem_name FROM drg_chrgitem ORDER BY drg_chrgitem_id`, 'DrgChrgitemList'));
app.post('/api/get-income-rvsp-group-list', (req, res) => runBasicQuery(req, res, () => `SELECT rvsp_group, rvsp_name FROM income_rvsp_group ORDER BY rvsp_group`, 'IncomeRvspGroupList'));

// 3c. Update income field
app.post('/api/update-income-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, income, field, value } = req.body;
        const allowed = {
            income_name: 'name', group2: 'group2', drg_group: 'drg_group',
            income_sss_group_code: 'income_sss_group_code', std_group: 'std_group',
            income_csmbs_code: 'income_csmbs_code', nk2_group: 'nk2_group',
            drg_chrgitem_id: 'drg_chrgitem_id', rvsp_group: 'rvsp_group'
        };
        const dbField = allowed[field];
        if (!dbField) return res.json({ success: false, error: 'ฟิลด์ไม่ถูกต้อง' });
        const saveVal = (value === '' || value === null) ? null : value;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE income SET ${dbField} = $1 WHERE income = $2`, [saveVal, income]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE income SET \`${dbField}\` = ? WHERE income = ?`, [saveVal, income]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// 4. ค่ารักษาพยาบาล (non-drug items)
app.post('/api/get-basic-nondrug', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const nameCheck = isPg
            ? `(CASE WHEN n.name ~ '[\\r\\n<>"''&]' THEN 'N' ELSE 'Y' END)`
            : `(CASE WHEN n.name REGEXP '[\\r\\n<>"''&]' THEN 'N' ELSE 'Y' END)`;
        const catCheck = isPg
            ? `(CASE WHEN n.sks_product_category_id::text IN ('6','7') THEN 'Y' ELSE 'N' END)`
            : `(CASE WHEN CAST(n.sks_product_category_id AS CHAR) IN ('6','7') THEN 'Y' ELSE 'N' END)`;
        // ติ๊กส่งเบิก (enable_sks_opd='Y') แล้ว ราคาเบิก (sks_coverage_price) ต้องมีค่ามากกว่า -1
        const priceCheck = `(CASE WHEN n.enable_sks_opd = 'Y' AND (n.sks_coverage_price IS NULL OR n.sks_coverage_price <= -1) THEN 'N'
                                  WHEN n.enable_sks_opd = 'Y' THEN 'Y'
                                  ELSE '' END)`;
        const buildQuery = () => `
            SELECT n.icode, n.name,
            ${nameCheck} AS name_check,
            n.unit, n.price, n.billcode, n.income, i.name AS income_name,
            n.nhso_adp_type_id, nat.nhso_adp_type_name, nac.nhso_adp_code,
            n.sks_product_category_id, spc.sks_product_category_name,
            ${catCheck} AS sks_product_category_check,
            n.sks_coverage_price, n.enable_sks_opd,
            ${priceCheck} AS sks_coverage_price_check
            FROM nondrugitems n
            LEFT OUTER JOIN income i ON i.income = n.income
            LEFT OUTER JOIN nhso_adp_type nat ON nat.nhso_adp_type_id = n.nhso_adp_type_id
            LEFT OUTER JOIN nhso_adp_code nac ON nac.nhso_adp_code = n.nhso_adp_code
            LEFT OUTER JOIN sks_product_category spc ON spc.sks_product_category_id = n.sks_product_category_id
            WHERE n.istatus = 'Y'
            ORDER BY n.income, n.name
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicNondrug error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 4b. Dropdown lists สำหรับ nondrug
app.post('/api/get-income-list',            (req, res) => runBasicQuery(req, res, () => `SELECT i.income, i.name FROM income i ORDER BY i.income`, 'IncomeList'));
app.post('/api/get-nhso-adp-type-list',     (req, res) => runBasicQuery(req, res, () => `SELECT nhso_adp_type_id, nhso_adp_type_name FROM nhso_adp_type ORDER BY nhso_adp_type_id`, 'NhsoAdpTypeList'));
app.post('/api/get-nhso-adp-code-list',     (req, res) => runBasicQuery(req, res, () => `SELECT nhso_adp_code, nhso_adp_code_name FROM nhso_adp_code ORDER BY nhso_adp_code`, 'NhsoAdpCodeList'));
app.post('/api/get-sks-product-cat-list',   (req, res) => runBasicQuery(req, res, () => `SELECT sks_product_category_id, sks_product_category_name FROM sks_product_category ORDER BY sks_product_category_id`, 'SksProductCatList'));

// 4c. Update nondrug field
app.post('/api/update-nondrug-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, icode, field, value } = req.body;
        const allowed = {
            name: 'name', unit: 'unit', price: 'price', billcode: 'billcode',
            sks_coverage_price: 'sks_coverage_price', enable_sks_opd: 'enable_sks_opd',
            income: 'income', nhso_adp_type_id: 'nhso_adp_type_id',
            nhso_adp_code: 'nhso_adp_code', sks_product_category_id: 'sks_product_category_id'
        };
        const dbField = allowed[field];
        if (!dbField) return res.json({ success: false, error: 'ฟิลด์ไม่ถูกต้อง' });
        const saveVal = (value === '' || value === null) ? null : value;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE nondrugitems SET ${dbField} = $1 WHERE icode = $2`, [saveVal, icode]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE nondrugitems SET \`${dbField}\` = ? WHERE icode = ?`, [saveVal, icode]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// 5. ข้อมูล Lab
app.post('/api/get-basic-lab', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;

        // เพิ่มฟิล no_lab_catalog อัตโนมัติถ้ายังไม่มี + เพิ่ม index บนคอลัมน์ที่ query นี้ join ด้วย (lab_catalog_import_detail ไม่มี index ทำให้ query ช้ามาก/timeout)
        const addCols = async (client, isPg) => {
            if (isPg) {
                await client.query(`ALTER TABLE lab_items           ADD COLUMN IF NOT EXISTS no_lab_catalog CHAR(1)`).catch(()=>{});
                await client.query(`ALTER TABLE lab_items_sub_group ADD COLUMN IF NOT EXISTS no_lab_catalog CHAR(1)`).catch(()=>{});
                await client.query(`CREATE INDEX IF NOT EXISTS idx_lab_catalog_import_detail_lc_code ON lab_catalog_import_detail(lab_catalog_lc_code)`).catch(()=>{});
                await client.query(`CREATE INDEX IF NOT EXISTS idx_lab_items_sub_group_icode ON lab_items_sub_group(group_icode)`).catch(()=>{});
                await client.query(`CREATE INDEX IF NOT EXISTS idx_lab_items_icode ON lab_items(icode)`).catch(()=>{});
            } else {
                // MySQL: ตรวจสอบก่อนเพิ่ม เพราะ IF NOT EXISTS รองรับแค่ MySQL 8.0.3+
                const checkCol = async (conn, tbl) => {
                    const [rows] = await conn.execute(
                        `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='no_lab_catalog'`,
                        [tbl]
                    );
                    return rows[0].cnt > 0;
                };
                if (!await checkCol(client, 'lab_items'))
                    await client.execute(`ALTER TABLE \`lab_items\` ADD COLUMN \`no_lab_catalog\` CHAR(1) NULL`).catch(()=>{});
                if (!await checkCol(client, 'lab_items_sub_group'))
                    await client.execute(`ALTER TABLE \`lab_items_sub_group\` ADD COLUMN \`no_lab_catalog\` CHAR(1) NULL`).catch(()=>{});

                const checkIndex = async (conn, tbl, idx) => {
                    const [rows] = await conn.execute(
                        `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?`,
                        [tbl, idx]
                    );
                    return rows[0].cnt > 0;
                };
                if (!await checkIndex(client, 'lab_catalog_import_detail', 'idx_lab_catalog_import_detail_lc_code'))
                    await client.execute(`CREATE INDEX \`idx_lab_catalog_import_detail_lc_code\` ON \`lab_catalog_import_detail\`(\`lab_catalog_lc_code\`)`).catch(()=>{});
                if (!await checkIndex(client, 'lab_items_sub_group', 'idx_lab_items_sub_group_icode'))
                    await client.execute(`CREATE INDEX \`idx_lab_items_sub_group_icode\` ON \`lab_items_sub_group\`(\`group_icode\`)`).catch(()=>{});
                if (!await checkIndex(client, 'lab_items', 'idx_lab_items_icode'))
                    await client.execute(`CREATE INDEX \`idx_lab_items_icode\` ON \`lab_items\`(\`icode\`)`).catch(()=>{});
            }
        };

        const buildQuery = () => `
            SELECT lig.lab_items_group_name, g.lab_items_sub_group_code AS lab_code,
            g.group_icode AS lab_icode, lc.lab_catalog_lc_code AS lab_catalog_icode,
            (CASE WHEN g.group_icode IS NOT NULL AND g.group_icode<>'' AND lc.lab_catalog_lc_code IS NOT NULL AND lc.lab_catalog_lc_code<>'' AND g.no_lab_catalog IS NULL THEN 'Y'
                  WHEN g.group_icode IS NULL AND lc.lab_catalog_lc_code IS NULL AND g.no_lab_catalog='Y' THEN 'Y'
                  WHEN g.group_icode IS NOT NULL AND g.group_icode<>'' AND (lc.lab_catalog_lc_code IS NULL OR lc.lab_catalog_lc_code='') AND g.no_lab_catalog IS NULL THEN 'N'
                  ELSE '' END) AS lab_catalog_icode_check,
            g.no_lab_catalog, g.lab_items_sub_group_name AS lab_name, g.group_price AS price, g.tmlt_code AS lab_tmlt,
            lc.lab_catalog_tmlt,
            (CASE WHEN g.tmlt_code IS NOT NULL AND g.tmlt_code<>'' AND lc.lab_catalog_tmlt IS NOT NULL AND lc.lab_catalog_tmlt<>'' AND g.no_lab_catalog IS NULL THEN 'Y'
                  WHEN g.tmlt_code IS NULL AND lc.lab_catalog_tmlt IS NULL AND g.no_lab_catalog='Y' THEN 'Y'
                  WHEN g.tmlt_code IS NOT NULL AND g.tmlt_code<>'' AND (lc.lab_catalog_tmlt IS NULL OR lc.lab_catalog_tmlt='') AND g.no_lab_catalog IS NULL THEN 'N'
                  ELSE '' END) AS lab_catalog_tmlt_check,
            lc.lab_catalog_name, n.name AS nondrug_name, 'Profile' AS lab_type,
            n.sks_coverage_price, p.price AS pttype_price,
            (CASE WHEN n.sks_coverage_price IS NULL OR p.price IS NULL THEN ''
                  WHEN n.sks_coverage_price<>p.price THEN 'N' ELSE 'Y' END) AS sks_price_check
            FROM lab_items_sub_group g
            LEFT OUTER JOIN lab_items_group lig ON lig.lab_items_group_code = g.lab_items_group_code
            LEFT OUTER JOIN lab_catalog_import_detail lc ON lc.lab_catalog_lc_code = g.group_icode
            LEFT OUTER JOIN nondrugitems n ON n.icode = g.group_icode
            LEFT OUTER JOIN pttype_items_price p ON p.items_table_code = n.icode AND p.pttype IN ('*1')
            WHERE (g.active_status='Y' OR g.active_status IS NULL OR g.active_status='')

            UNION ALL

            SELECT lig.lab_items_group_name, li.lab_items_code AS lab_code,
            (CASE WHEN (li.icode='' OR li.icode IS NULL) THEN 'ไม่ผูกค่าใช้จ่าย' ELSE li.icode END) AS lab_icode,
            lc.lab_catalog_lc_code AS lab_catalog_icode,
            (CASE WHEN li.icode IS NOT NULL AND li.icode<>'' AND lc.lab_catalog_lc_code IS NOT NULL AND lc.lab_catalog_lc_code<>'' AND li.no_lab_catalog IS NULL THEN 'Y'
                  WHEN li.icode IS NULL AND lc.lab_catalog_lc_code IS NULL AND li.no_lab_catalog='Y' THEN 'Y'
                  WHEN li.icode IS NOT NULL AND li.icode<>'' AND (lc.lab_catalog_lc_code IS NULL OR lc.lab_catalog_lc_code='') AND li.no_lab_catalog IS NULL THEN 'N'
                  ELSE 'Y' END) AS lab_catalog_icode_check,
            li.no_lab_catalog, li.lab_items_name AS lab_name, li.service_price AS price,
            (CASE WHEN (li.tmlt_code='' OR li.tmlt_code IS NULL) THEN 'ไม่ผูกค่าใช้จ่าย' ELSE li.tmlt_code END) AS lab_tmlt,
            lc.lab_catalog_tmlt,
            (CASE WHEN li.tmlt_code IS NOT NULL AND li.tmlt_code<>'' AND lc.lab_catalog_tmlt IS NOT NULL AND lc.lab_catalog_tmlt<>'' AND li.no_lab_catalog IS NULL THEN 'Y'
                  WHEN li.tmlt_code IS NULL AND lc.lab_catalog_tmlt IS NULL AND li.no_lab_catalog='Y' THEN 'Y'
                  WHEN li.tmlt_code IS NOT NULL AND li.tmlt_code<>'' AND (lc.lab_catalog_tmlt IS NULL OR lc.lab_catalog_tmlt='') AND li.no_lab_catalog IS NULL THEN 'N'
                  ELSE 'Y' END) AS lab_catalog_tmlt_check,
            lc.lab_catalog_name, n.name AS nondrug_name, 'Item' AS lab_type,
            n.sks_coverage_price, p.price AS pttype_price,
            (CASE WHEN n.sks_coverage_price IS NULL OR p.price IS NULL THEN ''
                  WHEN n.sks_coverage_price<>p.price THEN 'N' ELSE 'Y' END) AS sks_price_check
            FROM lab_items li
            LEFT OUTER JOIN lab_items_group lig ON lig.lab_items_group_code = li.lab_items_group
            LEFT OUTER JOIN lab_catalog_import_detail lc ON lc.lab_catalog_lc_code = li.icode
            LEFT OUTER JOIN nondrugitems n ON n.icode = li.icode
            LEFT OUTER JOIN pttype_items_price p ON p.items_table_code = n.icode AND p.pttype IN ('*1')
            WHERE li.active_status = 'Y'

            ORDER BY lab_items_group_name, lab_type DESC
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            await addCols(client, true);
            await client.query(`SET statement_timeout = 55000`); // 55 วินาที
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            await addCols(connection, false);
            await connection.execute(`SET SESSION max_execution_time = 55000`); // 55 วินาที (MySQL 5.7.8+)
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicLab error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 6. BloodBank
// เคยช้ามากเพราะสั่ง ALTER TABLE / CREATE INDEX ใหม่ทุกครั้งที่เปิดหน้า
// ตอนนี้ตรวจจากแคตตาล็อกก่อน (ไม่จับล็อก) แล้วค่อยสั่งเฉพาะตอนที่ยังไม่มีจริง ๆ
// และจำผลไว้ ครั้งต่อไปของฐานข้อมูลเดิมจะข้ามการตรวจไปเลย
const bbSchemaChecked = new Map();   // 'host:port/db' -> { hasCol: bool }

app.post('/api/get-basic-bloodbank', async (req, res) => {
    const t0 = Date.now();
    const step = {};
    try {
        const { host, port, database, user, password, type } = req.body;
        const cacheKey = host + ':' + port + '/' + database;

        // ---- ตรวจ/เตรียมโครงสร้างตาราง โดยไม่ไปค้างรอล็อก ----
        const ensureSchema = async (client, isPg) => {
            const cached = bbSchemaChecked.get(cacheKey);
            if (cached) { step.schema = 'ข้ามการตรวจ (ตรวจไปแล้ว)'; return cached.hasCol; }

            const s0 = Date.now();
            let hasCol = false;
            if (isPg) {
                const col = await client.query(
                    `SELECT 1 FROM information_schema.columns
                      WHERE table_name = 'lab_items' AND column_name = 'no_lab_catalog'`);
                hasCol = col.rowCount > 0;

                if (!hasCol) {
                    // ยอมแพ้เร็วดีกว่าไปขวางงานอื่นในโรงพยาบาล
                    await client.query('SET lock_timeout = 3000').catch(() => {});
                    try {
                        await client.query(`ALTER TABLE lab_items ADD COLUMN no_lab_catalog CHAR(1)`);
                        hasCol = true;
                    } catch (e) {
                        console.warn('BasicBloodBank: เพิ่มคอลัมน์ no_lab_catalog ไม่ได้ -', e.message);
                    }
                    await client.query('SET lock_timeout = 0').catch(() => {});
                }

                const ix = await client.query(
                    `SELECT 1 FROM pg_indexes
                      WHERE tablename = 'lab_catalog_import_detail'
                        AND indexname = 'idx_lab_catalog_import_detail_lc_code'`);
                if (!ix.rowCount) {
                    await client.query('SET lock_timeout = 3000').catch(() => {});
                    await client.query(
                        `CREATE INDEX idx_lab_catalog_import_detail_lc_code
                           ON lab_catalog_import_detail(lab_catalog_lc_code)`).catch(e =>
                        console.warn('BasicBloodBank: สร้างดัชนีไม่ได้ -', e.message));
                    await client.query('SET lock_timeout = 0').catch(() => {});
                }
            } else {
                const [c1] = await client.execute(
                    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
                      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lab_items'
                        AND COLUMN_NAME = 'no_lab_catalog'`);
                hasCol = c1[0].cnt > 0;
                if (!hasCol) {
                    try {
                        await client.execute(`ALTER TABLE \`lab_items\` ADD COLUMN \`no_lab_catalog\` CHAR(1) NULL`);
                        hasCol = true;
                    } catch (e) {
                        console.warn('BasicBloodBank: เพิ่มคอลัมน์ no_lab_catalog ไม่ได้ -', e.message);
                    }
                }
                const [i1] = await client.execute(
                    `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS
                      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lab_catalog_import_detail'
                        AND INDEX_NAME = 'idx_lab_catalog_import_detail_lc_code'`);
                if (!i1[0].cnt) {
                    await client.execute(
                        `CREATE INDEX \`idx_lab_catalog_import_detail_lc_code\`
                           ON \`lab_catalog_import_detail\`(\`lab_catalog_lc_code\`)`).catch(e =>
                        console.warn('BasicBloodBank: สร้างดัชนีไม่ได้ -', e.message));
                }
            }

            bbSchemaChecked.set(cacheKey, { hasCol: hasCol });
            step.schema = (Date.now() - s0) + ' ms';
            return hasCol;
        };

        // ถ้าเพิ่มคอลัมน์ไม่ได้ ก็ยังแสดงข้อมูลส่วนที่เหลือได้ แค่ช่องนั้นว่าง
        const buildQuery = (hasCol) => `
            SELECT bb.blb_bloodbank_items_id AS bloodbank_id,
            bb.blb_bloodbank_items_name AS bloodbank_name,
            bb.icode AS bloodbank_icode,
            bb.blb_bloodbank_items_unit AS bloodbank_unit,
            bb.tmlt_code AS bloodbank_tmlt,
            (CASE WHEN (bb.tmlt_code IS NULL OR bb.tmlt_code='') THEN 'N' ELSE 'Y' END) AS bloodbank_tmlt_check,
            lc.lab_catalog_lc_code AS lab_catalog_icode,
            (CASE WHEN (lc.lab_catalog_lc_code IS NULL OR lc.lab_catalog_lc_code='') THEN 'N' ELSE 'Y' END) AS lab_catalog_icode_check,
            lc.lab_catalog_tmlt,
            (CASE WHEN (lc.lab_catalog_tmlt IS NULL OR lc.lab_catalog_tmlt='') THEN 'N' ELSE 'Y' END) AS lab_catalog_tmlt_check,
            lc.lab_catalog_name, n.name AS nondrug_name, ${hasCol ? 'li.no_lab_catalog' : 'NULL AS no_lab_catalog'}
            FROM blb_bloodbank_items bb
            LEFT OUTER JOIN lab_catalog_import_detail lc ON lc.lab_catalog_lc_code = bb.icode
            LEFT OUTER JOIN nondrugitems n ON n.icode = bb.icode
            LEFT OUTER JOIN lab_items li ON li.icode = bb.icode
            WHERE bb.active = 'Y'
            GROUP BY bb.blb_bloodbank_items_id, bb.blb_bloodbank_items_name, bb.icode,
            bb.blb_bloodbank_items_unit, bb.tmlt_code, lc.lab_catalog_lc_code,
            lc.lab_catalog_tmlt, lc.lab_catalog_name, n.name${hasCol ? ', li.no_lab_catalog' : ''}
            ORDER BY bb.blb_bloodbank_items_name
        `;

        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            const c0 = Date.now();
            await client.connect();
            step.connect = (Date.now() - c0) + ' ms';

            // ตั้งเวลาจำกัดก่อนทำอะไรกับตาราง ของเดิมตั้งทีหลัง DDL จึงไม่คุ้มครอง
            await client.query('SET statement_timeout = 55000').catch(() => {});
            const hasCol = await ensureSchema(client, true);

            const q0 = Date.now();
            const result = await client.query(buildQuery(hasCol));
            step.select = (Date.now() - q0) + ' ms';
            await client.end();
            rows = result.rows;
        } else {
            const c0 = Date.now();
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            step.connect = (Date.now() - c0) + ' ms';

            await connection.execute('SET SESSION max_execution_time = 55000').catch(() => {});
            const hasCol = await ensureSchema(connection, false);

            const q0 = Date.now();
            const [r] = await connection.execute(buildQuery(hasCol));
            step.select = (Date.now() - q0) + ' ms';
            await connection.end();
            rows = r;
        }

        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        console.log('[BloodBank] ' + host + '/' + database + ' รวม ' + (Date.now() - t0) + ' ms  ' +
                    JSON.stringify(step) + '  ' + normalized.length + ' แถว');
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicBloodBank error (' + (Date.now() - t0) + ' ms, ' + JSON.stringify(step) + '):', error.message);
        res.json({ success: false, error: error.message });
    }
});

// อัปเดต no_lab_catalog
app.post('/api/set-no-lab-catalog', async (req, res) => {
    try {
        const { host, port, database, user, password, type, lab_icode, lab_type, value } = req.body;
        const val = (value === 'Y') ? 'Y' : null;
        const execute = async (conn, isPg) => {
            if (lab_type === 'Profile') {
                if (isPg) await conn.query('UPDATE lab_items_sub_group SET no_lab_catalog=$1 WHERE group_icode=$2', [val, lab_icode]);
                else await conn.execute('UPDATE `lab_items_sub_group` SET `no_lab_catalog`=? WHERE `group_icode`=?', [val, lab_icode]);
            } else {
                if (isPg) await conn.query('UPDATE lab_items SET no_lab_catalog=$1 WHERE icode=$2', [val, lab_icode]);
                else await conn.execute('UPDATE `lab_items` SET `no_lab_catalog`=? WHERE `icode`=?', [val, lab_icode]);
            }
        };
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await execute(client, true);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await execute(connection, false);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('SetNoLabCatalog error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 7. ข้อมูล X-Ray
app.post('/api/get-basic-xray', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT x.xray_items_code AS xray_code, x.xray_items_name AS xray_name,
            x.exposure_qty, x.service_price AS price,
            x.icode AS xray_icode, n.icode AS n_icode,
            (CASE WHEN n.icode IS NULL THEN 'N' ELSE 'Y' END) AS n_icode_check,
            n.name AS n_name, n.billcode
            FROM xray_items x
            LEFT OUTER JOIN nondrugitems n ON n.icode = x.icode
            WHERE x.active_status = 'Y'
            ORDER BY x.xray_items_name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicXray error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 7b. Update xray field
app.post('/api/update-xray-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, xray_code, field, value } = req.body;
        const allowed = { xray_name: 'xray_items_name', exposure_qty: 'exposure_qty', price: 'service_price' };
        const dbField = allowed[field];
        if (!dbField) return res.json({ success: false, error: 'ฟิลด์ไม่ถูกต้อง' });
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE xray_items SET ${dbField} = $1 WHERE xray_items_code = $2`, [value, xray_code]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE xray_items SET \`${dbField}\` = ? WHERE xray_items_code = ?`, [value, xray_code]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// 8. รายการยา
app.post('/api/get-basic-drug', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT d.icode, d.name AS drugname, d.strength, d.units, d.unitprice,
            d.dosageform, d.generic_name, d.trade_name, i1.name AS income_name,
            d.sks_price,
            (CASE WHEN d.sks_price IS NULL THEN 'N' ELSE 'Y' END) AS sks_price_check,
            s1.sks_product_category_name,
            (CASE WHEN (s1.sks_product_category_name IS NULL OR s1.sks_product_category_name='') THEN 'N' ELSE 'Y' END) AS sks_product_category_name_check,
            s2.sks_claim_control_type_name,
            (CASE WHEN (s2.sks_claim_control_type_name IS NULL OR s2.sks_claim_control_type_name='') THEN 'N' ELSE 'Y' END) AS sks_claim_control_type_name_check,
            d.sks_drug_code,
            (CASE WHEN (d.sks_drug_code IS NULL OR d.sks_drug_code='') THEN 'N' ELSE 'Y' END) AS sks_drug_code_check
            FROM drugitems d
            LEFT OUTER JOIN sks_product_category s1 ON s1.sks_product_category_id = d.sks_product_category_id
            LEFT OUTER JOIN sks_claim_control_type s2 ON s2.sks_claim_control_type_id = d.sks_clain_control_type_id
            LEFT OUTER JOIN sks_drug_code s3 ON s3.sks_drug_code = d.sks_drug_code
            LEFT OUTER JOIN income i1 ON i1.income = d.income
            WHERE d.istatus = 'Y'
            ORDER BY d.name, d.strength, d.units
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicDrug error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 8b. รายการยา (CSOP/SSOP/CIPN/AIPN) — ใช้ sks_reimb_price แทน sks_price
app.post('/api/get-basic-drug-reimb', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT d.icode, d.name AS drugname, d.strength, d.units, d.unitprice,
            d.dosageform, d.generic_name, d.trade_name, i1.name AS income_name,
            d.sks_reimb_price AS sks_price,
            (CASE WHEN d.sks_reimb_price IS NULL THEN 'N' ELSE 'Y' END) AS sks_price_check,
            s1.sks_product_category_name,
            (CASE WHEN (s1.sks_product_category_name IS NULL OR s1.sks_product_category_name='') THEN 'N' ELSE 'Y' END) AS sks_product_category_name_check,
            s2.sks_claim_control_type_name,
            (CASE WHEN (s2.sks_claim_control_type_name IS NULL OR s2.sks_claim_control_type_name='') THEN 'N' ELSE 'Y' END) AS sks_claim_control_type_name_check,
            d.sks_drug_code,
            (CASE WHEN (d.sks_drug_code IS NULL OR d.sks_drug_code='') THEN 'N' ELSE 'Y' END) AS sks_drug_code_check
            FROM drugitems d
            LEFT OUTER JOIN sks_product_category s1 ON s1.sks_product_category_id = d.sks_product_category_id
            LEFT OUTER JOIN sks_claim_control_type s2 ON s2.sks_claim_control_type_id = d.sks_clain_control_type_id
            LEFT OUTER JOIN sks_drug_code s3 ON s3.sks_drug_code = d.sks_drug_code
            LEFT OUTER JOIN income i1 ON i1.income = d.income
            WHERE d.istatus = 'Y'
            ORDER BY d.name, d.strength, d.units
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicDrugReimb error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 9. sks_icd10tm
app.post('/api/get-basic-icd10tm', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT os.code,
            sc.code AS icd10_sks,
            (CASE WHEN (sc.code IS NULL OR sc.code='') THEN 'N' ELSE 'Y' END) AS cut_check,
            (CASE WHEN (os.code IS NULL OR os.code='') THEN 'N' ELSE 'Y' END) AS import_check
            FROM ovst_sks_icd10tm os
            LEFT OUTER JOIN sks_icd10tm_check sc ON sc.code = os.code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('BasicIcd10tm error:', error);
        res.json({ success: false, error: error.message });
    }
});

// 10. หัตถการผู้ป่วยนอก
app.post('/api/get-basic-opd-procedure', async (req, res) => {
    runBasicQuery(req, res, () => `
        SELECT
            e.er_oper_code,
            CASE WHEN (e.er_oper_code IS NULL OR e.er_oper_code = '') THEN 'N' ELSE 'Y' END AS check_er_oper_code,
            e.name,
            CASE WHEN (e.name IS NULL OR e.name = '') THEN 'N' ELSE 'Y' END AS check_name
        FROM er_oper e
        ORDER BY e.er_oper_code
    `, 'BasicOpdProcedure');
});

// 11. รายการผ่าตัด
app.post('/api/get-basic-or-operation', async (req, res) => {
    runBasicQuery(req, res, () => `
        SELECT
            o.oper_code,
            CASE WHEN (o.oper_code IS NULL OR o.oper_code = '') THEN 'N' ELSE 'Y' END AS check_oper_code,
            o.name,
            CASE WHEN (o.name IS NULL OR o.name = '') THEN 'N' ELSE 'Y' END AS check_name
        FROM operation_item o
        ORDER BY o.oper_code
    `, 'BasicOrOperation');
});

// ==================== position_check table management ====================

async function dbRun(type, { host, port, database, user, password }, sql, params = []) {
    if (type === 'postgresql') {
        const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
        await client.connect();
        let n = 0;
        const pgSql = sql.replace(/\?/g, () => `$${++n}`);
        const result = await client.query(pgSql, params);
        await client.end();
        return result.rows;
    } else {
        const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
        const [rows] = await connection.execute(sql, params);
        await connection.end();
        return rows;
    }
}

// สร้างตาราง position_check
app.post('/api/create-position-check-table', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const db = { host, port, database, user, password };
        if (type === 'postgresql') {
            await dbRun(type, db, `
                CREATE TABLE IF NOT EXISTS position_check (
                    position_check_id SERIAL       NOT NULL,
                    position_id       INTEGER       NOT NULL,
                    position_name     VARCHAR(200)  NOT NULL,
                    CONSTRAINT pk_position_check PRIMARY KEY (position_check_id)
                )
            `);
            await dbRun(type, db, `
                CREATE UNIQUE INDEX IF NOT EXISTS idx_position_check_id
                ON position_check USING BTREE (position_check_id)
            `);
        } else {
            await dbRun(type, db, `
                CREATE TABLE IF NOT EXISTS \`position_check\` (
                    \`position_check_id\` INT NOT NULL AUTO_INCREMENT COMMENT 'PK',
                    \`position_id\`       INT NOT NULL               COMMENT 'รหัสตำแหน่ง',
                    \`position_name\`     VARCHAR(200) NOT NULL       COMMENT 'ชื่อตำแหน่ง',
                    PRIMARY KEY (\`position_check_id\`),
                    UNIQUE INDEX \`idx_position_check_id\` (\`position_check_id\`) USING BTREE
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
        res.json({ success: true, message: 'สร้างตาราง position_check สำเร็จ' });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ดึงรายการ position_check ทั้งหมด
app.post('/api/get-position-check', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const rows = await dbRun(type, { host, port, database, user, password },
            'SELECT position_check_id, position_id, position_name FROM position_check ORDER BY position_check_id'
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// เพิ่มรายการ position_check
app.post('/api/insert-position-check', async (req, res) => {
    try {
        const { host, port, database, user, password, type, position_id, position_name } = req.body;
        await dbRun(type, { host, port, database, user, password },
            'INSERT INTO position_check (position_id, position_name) VALUES (?, ?)',
            [position_id, position_name]
        );
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ลบรายการ position_check
app.post('/api/delete-position-check', async (req, res) => {
    try {
        const { host, port, database, user, password, type, position_check_id } = req.body;
        await dbRun(type, { host, port, database, user, password },
            'DELETE FROM position_check WHERE position_check_id = ?',
            [position_check_id]
        );
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ==================== FDH Basic Data Endpoints ====================

app.post('/api/get-fdh-pname', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT p.name, v.provis_pname_long_name, p.sex, p.provis_code,
            (CASE WHEN p.provis_code = v.provis_pname_code THEN 'Y' ELSE 'N' END) AS pname_check
            FROM pname p
            LEFT OUTER JOIN provis_pname v ON p.provis_code = v.provis_pname_code
            ORDER BY p.provis_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH pname error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-nationality', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT n.nationality, n.name, n.nhso_code,
            (CASE WHEN n.nhso_code = p.code AND n.name = p.name THEN 'Y' ELSE 'N' END) AS nationality_check
            FROM nationality n
            LEFT OUTER JOIN provis_nation p ON p.code = n.nhso_code
            ORDER BY n.nhso_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH nationality error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-marrystatus', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT m.code, m.name, m.nhso_marriage_code,
            (CASE WHEN m.nhso_marriage_code = p.code THEN 'Y' ELSE 'N' END) AS marry_check
            FROM marrystatus m
            LEFT OUTER JOIN provis_mstatus p ON p.code = m.nhso_marriage_code
            ORDER BY m.code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH marrystatus error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-sex', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `SELECT code, name FROM sex`;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH sex error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-occupation', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT c.name, c.occupation, c.nhso_code,
            (CASE WHEN c.nhso_code = p.code THEN 'Y' ELSE 'N' END) AS occupa_check
            FROM occupation c
            LEFT OUTER JOIN provis_occupa p ON p.code = c.nhso_code
            ORDER BY c.nhso_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH occupation error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-religion', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT r.religion, r.name,
            (CASE WHEN r.nhso_code = p.code THEN 'Y' ELSE 'N' END) AS religion_check,
            p.code AS provis_code, p.name AS provis_name, r.nhso_code
            FROM religion r
            LEFT OUTER JOIN provis_religion p ON p.code = r.nhso_code
            ORDER BY r.nhso_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH religion error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-spclty', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const lenFn = isPg ? 'CHAR_LENGTH' : 'LENGTH';
        const buildQuery = () => `
            SELECT spclty, name, provis_code, nhso_code,
            (CASE WHEN provis_code <> '' OR ${lenFn}(provis_code) = 5 THEN 'Y' ELSE 'N' END) AS provis_check,
            (CASE WHEN nhso_code <> '' THEN 'Y' ELSE 'N' END) AS nhso_check
            FROM spclty
            ORDER BY nhso_code
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH spclty error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-dchtype', async (req, res) => {
    runBasicQuery(req, res, () => `
        SELECT dchtype, name, nhso_dchtype,
        (CASE WHEN nhso_dchtype <> '' THEN 'Y' ELSE 'N' END) AS dchtype_check
        FROM dchtype ORDER BY dchtype
    `, 'FDH dchtype');
});

app.post('/api/get-fdh-dchstts', async (req, res) => {
    runBasicQuery(req, res, () => `
        SELECT dchstts, name, nhso_dchstts,
        (CASE WHEN nhso_dchstts <> '' THEN 'Y' ELSE 'N' END) AS dchstts_check
        FROM dchstts ORDER BY dchstts
    `, 'FDH dchstts');
});

app.post('/api/get-fdh-diagtype', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT d.diagtype, d.nhso_code, d.name,
            (CASE WHEN d.nhso_code = p.code THEN 'Y' ELSE 'N' END) AS diagtype_check
            FROM diagtype d
            LEFT OUTER JOIN provis_diagtype p ON p.code = d.nhso_code
            ORDER BY d.nhso_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH diagtype error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-er-oper-code', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT e.er_oper_code, e.name, n.price, n.name AS nonname,
            (CASE WHEN e.icode <> '' AND e.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            e.icd9cm,
            (CASE WHEN e.icd9cm = m.code THEN 'Y' ELSE 'N' END) AS icd9cm_check,
            e.export_proced,
            (CASE WHEN e.export_proced = 'Y' THEN 'Y' ELSE 'N' END) AS export_proced_check
            FROM er_oper_code e
            LEFT OUTER JOIN nondrugitems n ON n.icode = e.icode
            LEFT OUTER JOIN icd9cm1 m ON m.code = e.icd9cm
            WHERE e.active_status = 'Y' AND n.income = '11'
            ORDER BY e.name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH er_oper_code error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-nondrugite', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const nameCheck = isPg
            ? `(CASE WHEN n.name ~ '[\\r\\n<>"''&]' THEN 'N' ELSE 'Y' END)`
            : `(CASE WHEN n.name REGEXP '[\\r\\n<>"''&]' THEN 'N' ELSE 'Y' END)`;
        const buildQuery = () => `
            SELECT n.icode, n.name,
            ${nameCheck} AS name_check,
            n.unit, n.price, n.billcode, n.income, i.name AS income_name,
            nat.nhso_adp_type_name,
            (CASE
              WHEN i.drg_chrgitem_id='1'  AND n.nhso_adp_type_id='10' THEN 'Y'
              WHEN i.drg_chrgitem_id='2'  AND n.nhso_adp_type_id='2'  THEN 'Y'
              WHEN i.drg_chrgitem_id='5'  AND n.nhso_adp_type_id='11' THEN 'Y'
              WHEN i.drg_chrgitem_id='6'  AND n.nhso_adp_type_id='14' THEN 'Y'
              WHEN i.drg_chrgitem_id='7'  AND n.nhso_adp_type_id='15' THEN 'Y'
              WHEN i.drg_chrgitem_id='8'  AND n.nhso_adp_type_id='16' THEN 'Y'
              WHEN i.drg_chrgitem_id='9'  AND n.nhso_adp_type_id='9'  THEN 'Y'
              WHEN i.drg_chrgitem_id='10' AND n.nhso_adp_type_id='18' THEN 'Y'
              WHEN i.drg_chrgitem_id='11' AND n.nhso_adp_type_id='19' THEN 'Y'
              WHEN i.drg_chrgitem_id='12' AND n.nhso_adp_type_id='17' THEN 'Y'
              WHEN i.drg_chrgitem_id='13' AND n.nhso_adp_type_id='12' THEN 'Y'
              WHEN i.drg_chrgitem_id='14' AND n.nhso_adp_type_id='20' THEN 'Y'
              WHEN i.drg_chrgitem_id='15' AND n.nhso_adp_type_id='13' THEN 'Y'
              WHEN i.drg_chrgitem_id='16' AND n.nhso_adp_type_id='19' THEN 'Y'
              WHEN i.drg_chrgitem_id='17' AND n.nhso_adp_type_id='3'  THEN 'Y'
              WHEN i.drg_chrgitem_id='18' AND n.nhso_adp_type_id='4'  THEN 'Y'
              WHEN i.drg_chrgitem_id='19' AND n.nhso_adp_type_id='3'  THEN 'Y'
              ELSE 'N' END) AS check_adp_type,
            n.nhso_adp_type_id, n.nhso_adp_code,
            n.sks_coverage_price, n.enable_sks_opd, n.income_phdb_code,
            (CASE WHEN n.income_phdb_code <> '' THEN 'Y' ELSE 'N' END) AS check_phdb
            FROM nondrugitems n
            LEFT OUTER JOIN income i ON i.income = n.income
            LEFT OUTER JOIN drg_chrgitem d ON d.drg_chrgitem_id = i.drg_chrgitem_id
            LEFT OUTER JOIN nhso_adp_type nat ON nat.nhso_adp_type_id = n.nhso_adp_type_id
            LEFT OUTER JOIN nhso_adp_code nac ON nac.nhso_adp_code = n.nhso_adp_code
            LEFT OUTER JOIN sks_product_category spc ON spc.sks_product_category_id = n.sks_product_category_id
            WHERE n.istatus = 'Y'
            ORDER BY n.income, n.name
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH nondrugite error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-physic-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT p.physic_items_id, p.name, p.price, n.name AS nonname,
            (CASE WHEN p.icode <> '' AND p.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            p.icd9, p.f43_rehab_code,
            (CASE WHEN p.f43_rehab_code <> '' THEN 'Y' ELSE 'N' END) AS export43_check,
            (CASE WHEN p.icd9 = m.code THEN 'Y' ELSE 'N' END) AS icd9_check,
            p.icd9_ipd_active_status,
            (CASE WHEN p.icd9_ipd_active_status = 'Y' THEN 'Y' ELSE 'N' END) AS ipd_active_check
            FROM physic_items p
            LEFT OUTER JOIN nondrugitems n ON n.icode = p.icode
            LEFT OUTER JOIN icd9cm1 m ON m.code = p.icd9
            WHERE p.active_status = 'Y'
            ORDER BY p.name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH physic_items error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-ipt-oper-code', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT e.ipt_oper_code, e.name, n.price, n.name AS nonname,
            (CASE WHEN e.icode <> '' AND e.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            e.icd9cm,
            (CASE WHEN e.icd9cm = m.code THEN 'Y' ELSE 'N' END) AS icd9cm_check
            FROM ipt_oper_code e
            LEFT OUTER JOIN nondrugitems n ON n.icode = e.icode
            LEFT OUTER JOIN icd9cm1 m ON m.code = e.icd9cm
            WHERE e.active_status = 'Y' AND n.income = '11'
            ORDER BY e.name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH ipt_oper_code error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-operation-item', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT e.operation_item_id, e.name, n.price, n.name AS nonname,
            (CASE WHEN e.icode <> '' AND e.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            e.icd9,
            (CASE WHEN e.icd9 = m.code THEN 'Y' ELSE 'N' END) AS icd9cm_check
            FROM operation_item e
            LEFT OUTER JOIN nondrugitems n ON n.icode = e.icode
            LEFT OUTER JOIN icd9cm1 m ON m.code = e.icd9
            WHERE e.active_status = 'Y' AND n.income = '11'
            ORDER BY e.name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH operation_item error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-health-med-o', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const substrFn = isPg
            ? `SUBSTRING(m.code, 8, 9)`
            : `SUBSTRING(m.code, 8, 9)`;
        const buildQuery = () => `
            SELECT e.health_med_operation_item_id, e.health_med_operation_item_name,
            e.price,
            (CASE WHEN e.icode <> '' AND e.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            n.name AS nonname,
            e.icd10tm,
            (CASE WHEN e.icd10tm IS NOT NULL THEN 'Y' ELSE 'N' END) AS icd10tm_check,
            r.health_med_operation_item_id AS organ_id,
            (CASE WHEN r.health_med_operation_item_id IS NULL THEN 'N' ELSE 'Y' END) AS organ_check
            FROM health_med_operation_item e
            LEFT OUTER JOIN nondrugitems n ON n.icode = e.icode
            LEFT OUTER JOIN health_med_operation_code m ON m.icd10tm = e.icd10tm
            LEFT OUTER JOIN (
                SELECT health_med_operation_item_id FROM health_med_operation_item_organ
                GROUP BY health_med_operation_item_id
            ) r ON r.health_med_operation_item_id = e.health_med_operation_item_id
            WHERE e.health_med_operation_type_id IS NOT NULL
            ORDER BY e.health_med_operation_item_name
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH health_med_o error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-dttm', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT d.code, d.name, d.opd_price1, n.name AS nonname,
            (CASE WHEN d.icode <> '' AND d.icode = n.icode THEN 'Y' ELSE 'N' END) AS price_check,
            d.icd9cm,
            (CASE WHEN d.icd9cm = m.code THEN 'Y' ELSE 'N' END) AS icd9cm_check,
            d.export_eclaim_icd10tm,
            (CASE WHEN d.export_eclaim_icd10tm = 'Y' THEN 'Y' ELSE 'N' END) AS export_proced_check
            FROM dttm d
            LEFT OUTER JOIN nondrugitems n ON n.icode = d.icode
            LEFT OUTER JOIN icd9cm1 m ON m.code = d.icd9cm
            WHERE d.active_status = 'Y'
            ORDER BY d.name
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH dttm error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-doctor-tha', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT h.health_med_doctor_id, h.health_med_doctor_name, h.license_number,
            (CASE WHEN d.licenseno <> '' THEN 'Y' ELSE 'N' END) AS licenseno_check,
            hh.health_med_curriculum_name,
            l.health_med_license_type_name,
            (CASE WHEN h.doctor_code <> '' THEN 'Y' ELSE 'N' END) AS doctor_check
            FROM health_med_doctor h
            LEFT OUTER JOIN doctor d ON d.code = h.doctor_code
            LEFT OUTER JOIN health_med_curriculum hh ON h.health_med_curriculum_id = hh.health_med_curriculum_id
            LEFT OUTER JOIN health_med_license_type l ON l.health_med_license_type_id = h.health_med_license_type_id
            WHERE d.provider_type_code IN ('081','082','084','085')
            AND h.active_status = 'Y'
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH doctor_tha error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-pttype', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT p.pttype, p.name, p.pcode, p.hipdata_code,
            p.nhso_code, p.grouper_version,
            (CASE WHEN p.grouper_version = '6' THEN 'Y' ELSE 'N' END) AS drg_group_check,
            p.print_presc_ned,
            (CASE WHEN p.print_presc_ned = 'Y' THEN 'Y' ELSE 'N' END) AS print_presc_ned_check,
            p.export_eclaim,
            (CASE WHEN p.export_eclaim = 'Y' THEN 'Y' ELSE 'N' END) AS export_eclaim_check,
            p.default_request_funds,
            (CASE WHEN p.default_request_funds = 'Y' THEN 'Y' ELSE 'N' END) AS default_request_funds_check,
            p.finance_round_money,
            (CASE WHEN p.finance_round_money = 'Y' THEN 'N' ELSE 'Y' END) AS finance_round_money_check,
            p.inc_round_money,
            (CASE WHEN p.inc_round_money = 'Y' THEN 'N' ELSE 'Y' END) AS inc_round_money_check,
            p.round_money,
            (CASE WHEN p.round_money = 'Y' THEN 'N' ELSE 'Y' END) AS round_money_check
            FROM pttype p
            WHERE p.isuse = 'Y' AND p.hipdata_code IN ('UCS','WEL') AND p.paidst = '02'
            ORDER BY p.pttype
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH pttype error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-provis-instype', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = (pg) => `
            SELECT nhso_code, name,
            'เพิ่มข้อมูลสิทธิในตาราง provis_instype' AS note
            FROM pttype
            WHERE nhso_code NOT IN (SELECT code FROM provis_instype)
            ORDER BY nhso_code
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery(true));
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery(false));
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH provis_instype error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-fdh-drug', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `
            SELECT d.icode, d.name AS drugname, d.strength, d.units, d.unitprice,
            d.dosageform, d.generic_name, d.trade_name, i1.name AS income_name,
            d.sks_price,
            (CASE WHEN d.sks_price IS NULL THEN 'N' ELSE 'Y' END) AS sks_price_check,
            s1.sks_product_category_name,
            (CASE WHEN (s1.sks_product_category_name IS NULL OR s1.sks_product_category_name = '') THEN 'N' ELSE 'Y' END) AS sks_product_category_name_check,
            s2.sks_claim_control_type_name,
            (CASE WHEN (s2.sks_claim_control_type_name IS NULL OR s2.sks_claim_control_type_name = '') THEN 'N' ELSE 'Y' END) AS sks_claim_control_type_name_check,
            d.sks_drug_code,
            (CASE WHEN (d.sks_drug_code IS NULL OR d.sks_drug_code = '') THEN 'N' ELSE 'Y' END) AS sks_drug_code_check,
            d.csmbs_claim_cat,
            a.nhso_adp_type_name,
            d.nhso_adp_code,
            d.ttmt_code
            FROM drugitems d
            LEFT OUTER JOIN sks_product_category s1 ON s1.sks_product_category_id = d.sks_product_category_id
            LEFT OUTER JOIN sks_claim_control_type s2 ON s2.sks_claim_control_type_id = d.sks_clain_control_type_id
            LEFT OUTER JOIN sks_drug_code s3 ON s3.sks_drug_code = d.sks_drug_code
            LEFT JOIN nhso_adp_type a ON a.nhso_adp_type_id = d.nhso_adp_type_id
            LEFT OUTER JOIN income i1 ON i1.income = d.income
            WHERE d.istatus = 'Y'
            ORDER BY d.name, d.strength, d.units
        `;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 20000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 20000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH drug error:', error);
        res.json({ success: false, error: error.message });
    }
});

// drugcat — ข้อมูลหมวดหมู่ยา
app.post('/api/get-fdh-drugcat', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `SELECT * FROM drugcat ORDER BY drugcat_id`;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// labcat — ข้อมูลหมวดหมู่ Lab
app.post('/api/get-fdh-labcat', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const buildQuery = () => `SELECT * FROM lab_catalog ORDER BY lab_catalog_lc_code`;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(buildQuery());
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(buildQuery());
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k.toLowerCase()]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});


app.post('/api/get-fdh-accident-type', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT * FROM ipt_accident_type`, 'FDH accident_type');
});

app.post('/api/get-fdh-accident-case', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT * FROM ipt_accident_ae_type`, 'FDH accident_case');
});

app.post('/api/get-fdh-emergency-ind', async (req, res) => {
    runBasicQuery(req, res, () => `SELECT * FROM ipt_accident_emtype`, 'FDH emergency_ind');
});

// ==================== FDH Generic Update Field ====================
app.post('/api/fdh-update-field', async (req, res) => {
    try {
        const { host, port, database, user, password, type, table, pkField, pkValue, field, value } = req.body;

        // Whitelist: table → { pkField, editableFields[] }
        const WHITELIST = {
            pname:       { pkField: 'name',                        editableFields: ['sex', 'provis_code'] },
            nationality: { pkField: 'nationality',                  editableFields: ['name', 'nhso_code'] },
            marrystatus: { pkField: 'code',                        editableFields: ['name', 'nhso_marriage_code'] },
            sex:         { pkField: 'code',                        editableFields: ['name'] },
            occupation:  { pkField: 'occupation',                  editableFields: ['name', 'nhso_code'] },
            spclty:      { pkField: 'spclty',                      editableFields: ['name', 'provis_code', 'nhso_code'] },
            dchtype:     { pkField: 'dchtype',                     editableFields: ['name', 'nhso_dchtype'] },
            dchstts:     { pkField: 'dchstts',                     editableFields: ['name', 'nhso_dchstts'] },
            diagtype:    { pkField: 'diagtype',                    editableFields: ['name', 'nhso_code'] },
            er_oper_code:{ pkField: 'er_oper_code',                editableFields: ['name', 'icd9cm', 'export_proced'] },
            nondrugitems:{ pkField: 'icode',                       editableFields: ['name', 'unit', 'price', 'billcode', 'income', 'income_phdb_code', 'nhso_adp_type_id', 'nhso_adp_code', 'sks_coverage_price', 'enable_sks_opd'] },
            physic_items:{ pkField: 'physic_items_id',             editableFields: ['name', 'price', 'icd9', 'f43_rehab_code', 'icd9_ipd_active_status'] },
            operation_item:{ pkField: 'operation_item_id',         editableFields: ['name', 'icd9'] },
            health_med_operation_item:{ pkField: 'health_med_operation_item_id', editableFields: ['health_med_operation_item_name', 'price', 'icd10tm'] },
            dttm:        { pkField: 'code',                        editableFields: ['name', 'opd_price1', 'icd9cm', 'export_eclaim_icd10tm'] },
            pttype:      { pkField: 'pttype',                      editableFields: ['name', 'pcode', 'hipdata_code', 'nhso_code', 'grouper_version', 'print_presc_ned', 'export_eclaim', 'default_request_funds', 'finance_round_money', 'inc_round_money', 'round_money'] },
            ipt_accident_type:   { pkField: 'accident_type_id',    editableFields: ['accident_type_name'] },
            ipt_accident_ae_type:{ pkField: 'accident_ae_type_id', editableFields: ['accident_ae_type_name'] },
            ipt_accident_emtype: { pkField: 'accident_emtype_id',  editableFields: ['accident_emtype_name'] },
            ipt_oper_code:       { pkField: 'ipt_oper_code',        editableFields: ['name', 'icd9cm'] },
            health_med_doctor:   { pkField: 'health_med_doctor_id', editableFields: ['health_med_doctor_name', 'license_number', 'doctor_code'] },
            drugitems:           { pkField: 'icode',                editableFields: ['sks_price', 'sks_drug_code', 'sks_product_category_id', 'sks_clain_control_type_id', 'did', 'tmt_tp_code', 'units'] },
            drugcat:             { pkField: 'drugcat_id',           editableFields: ['drugcat_name', 'drug_usage_type_id'] },
            lab_catalog:         { pkField: 'lab_catalog_lc_code',  editableFields: ['lab_catalog_lc_name', 'lab_catalog_group_code'] },
            religion:            { pkField: 'religion',              editableFields: ['name', 'nhso_code'] },
        };

        if (!table || !pkField || pkValue === undefined || !field) {
            return res.json({ success: false, error: 'ข้อมูลไม่ครบถ้วน' });
        }

        const allowed = WHITELIST[table];
        if (!allowed) return res.json({ success: false, error: `ไม่อนุญาตตาราง: ${table}` });
        if (allowed.pkField !== pkField) return res.json({ success: false, error: `pkField ไม่ถูกต้อง` });
        if (!allowed.editableFields.includes(field)) return res.json({ success: false, error: `ฟิลด์ไม่ได้รับอนุญาต: ${field}` });

        const trimmedValue = (value === null || value === undefined) ? null : String(value).trim();

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE "${table}" SET "${field}" = $1 WHERE "${pkField}" = $2`, [trimmedValue, pkValue]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE \`${table}\` SET \`${field}\` = ? WHERE \`${pkField}\` = ?`, [trimmedValue, pkValue]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('fdh-update-field error:', error);
        res.json({ success: false, error: error.message });
    }
});

// นำเข้า code จาก ovst_sks_icd10tm → sks_icd10tm_check
app.post('/api/import-icd10tm-tt', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const buildInsert = () => isPg
            ? `INSERT INTO sks_icd10tm_check (code)
               SELECT os.code FROM ovst_sks_icd10tm os
               WHERE NOT EXISTS (SELECT 1 FROM sks_icd10tm_check sc WHERE sc.code = os.code)
               ON CONFLICT (code) DO NOTHING`
            : `INSERT IGNORE INTO \`sks_icd10tm_check\` (code)
               SELECT os.code FROM ovst_sks_icd10tm os
               WHERE os.code NOT IN (SELECT code FROM sks_icd10tm_check)`;

        let inserted = 0;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            // ensure table exists
            await client.query(`CREATE TABLE IF NOT EXISTS sks_icd10tm_check (code VARCHAR(10) NOT NULL, CONSTRAINT pk_sks_icd10tm_check PRIMARY KEY (code))`);
            const result = await client.query(buildInsert());
            inserted = result.rowCount || 0;
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(`CREATE TABLE IF NOT EXISTS \`sks_icd10tm_check\` (\`code\` VARCHAR(10) NOT NULL, PRIMARY KEY (\`code\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            const [result] = await connection.execute(buildInsert());
            inserted = result.affectedRows || 0;
            await connection.end();
        }
        res.json({ success: true, inserted });
    } catch (error) {
        console.error('import-icd10tm-tt error:', error);
        res.json({ success: false, error: error.message });
    }
});

// นำเข้า codes array → sks_icd10tm_check
app.post('/api/import-icd10tm-codes', async (req, res) => {
    try {
        const { host, port, database, user, password, type, codes } = req.body;
        if (!codes || !codes.length) return res.json({ success: false, error: 'ไม่มีข้อมูล code' });

        const isPg = type === 'postgresql';
        let inserted = 0, skipped = 0;

        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`CREATE TABLE IF NOT EXISTS sks_icd10tm_check (code VARCHAR(10) NOT NULL, CONSTRAINT pk_sks_icd10tm_check PRIMARY KEY (code))`);
            for (const code of codes) {
                try {
                    await client.query(`INSERT INTO sks_icd10tm_check (code) VALUES ($1) ON CONFLICT (code) DO NOTHING`, [code]);
                    inserted++;
                } catch(e) { skipped++; }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(`CREATE TABLE IF NOT EXISTS \`sks_icd10tm_check\` (\`code\` VARCHAR(10) NOT NULL, PRIMARY KEY (\`code\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            for (const code of codes) {
                try {
                    const [r] = await connection.execute(`INSERT IGNORE INTO \`sks_icd10tm_check\` (code) VALUES (?)`, [code]);
                    if (r.affectedRows > 0) inserted++; else skipped++;
                } catch(e) { skipped++; }
            }
            await connection.end();
        }
        res.json({ success: true, inserted, skipped });
    } catch (error) {
        console.error('import-icd10tm-codes error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== ตรวจสอบและสร้างตารางที่จำเป็น ====================

// ตรวจสอบสถานะตารางที่จำเป็นทั้งหมด
app.post('/api/check-required-tables', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';

        const checkTable = async (conn, tbl) => {
            if (isPg) {
                const r = await conn.query(`SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`, [tbl]);
                return parseInt(r.rows[0].cnt) > 0;
            } else {
                const [rows] = await conn.execute(`SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`, [tbl]);
                return rows[0].cnt > 0;
            }
        };
        const checkCol = async (conn, tbl, col) => {
            if (isPg) {
                const r = await conn.query(`SELECT COUNT(*) AS cnt FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2`, [tbl, col]);
                return parseInt(r.rows[0].cnt) > 0;
            } else {
                const [rows] = await conn.execute(`SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [tbl, col]);
                return rows[0].cnt > 0;
            }
        };

        let conn;
        if (isPg) {
            conn = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await conn.connect();
        } else {
            conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
        }

        const results = [
            { key: 'position_check',                    label: 'ตาราง position_check',                   exists: await checkTable(conn, 'position_check') },
            { key: 'lab_items_no_lab_catalog',           label: 'ฟิล lab_items.no_lab_catalog',           exists: await checkCol(conn, 'lab_items', 'no_lab_catalog') },
            { key: 'lab_items_sub_group_no_lab_catalog', label: 'ฟิล lab_items_sub_group.no_lab_catalog', exists: await checkCol(conn, 'lab_items_sub_group', 'no_lab_catalog') },
            { key: 'sks_icd10tm_check',                  label: 'ตาราง sks_icd10tm_check',                exists: await checkTable(conn, 'sks_icd10tm_check') },
            { key: 'drugitems_cancer',                   label: 'ตาราง drugitems_cancer',                 exists: await checkTable(conn, 'drugitems_cancer') },
            { key: 'drug_morphine',                      label: 'ตาราง drug_morphine',                    exists: await checkTable(conn, 'drug_morphine') }
        ];

        if (isPg) await conn.end(); else await conn.end();
        res.json({ success: true, data: results });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// สร้างตาราง/เพิ่มฟิลตาม key
app.post('/api/create-required-table', async (req, res) => {
    try {
        const { host, port, database, user, password, type, key } = req.body;
        const isPg = type === 'postgresql';
        let conn;
        if (isPg) {
            conn = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await conn.connect();
        } else {
            conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
        }

        if (key === 'position_check') {
            if (isPg) {
                await conn.query(`CREATE TABLE IF NOT EXISTS position_check (position_check_id SERIAL NOT NULL, position_id INTEGER NOT NULL, position_name VARCHAR(200) NOT NULL, CONSTRAINT pk_position_check PRIMARY KEY (position_check_id))`);
                await conn.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_position_check_id ON position_check USING BTREE (position_check_id)`);
            } else {
                await conn.execute(`CREATE TABLE IF NOT EXISTS \`position_check\` (\`position_check_id\` INT NOT NULL AUTO_INCREMENT, \`position_id\` INT NOT NULL, \`position_name\` VARCHAR(200) NOT NULL, PRIMARY KEY (\`position_check_id\`), UNIQUE INDEX \`idx_position_check_id\` (\`position_check_id\`) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            }
        } else if (key === 'lab_items_no_lab_catalog') {
            if (isPg) await conn.query(`ALTER TABLE lab_items ADD COLUMN IF NOT EXISTS no_lab_catalog CHAR(1)`);
            else await conn.execute(`ALTER TABLE \`lab_items\` ADD COLUMN \`no_lab_catalog\` CHAR(1) NULL`).catch(()=>{});
        } else if (key === 'lab_items_sub_group_no_lab_catalog') {
            if (isPg) await conn.query(`ALTER TABLE lab_items_sub_group ADD COLUMN IF NOT EXISTS no_lab_catalog CHAR(1)`);
            else await conn.execute(`ALTER TABLE \`lab_items_sub_group\` ADD COLUMN \`no_lab_catalog\` CHAR(1) NULL`).catch(()=>{});
        } else if (key === 'sks_icd10tm_check') {
            if (isPg) {
                await conn.query(`CREATE TABLE IF NOT EXISTS sks_icd10tm_check (code VARCHAR(10) NOT NULL, CONSTRAINT pk_sks_icd10tm_check PRIMARY KEY (code))`);
                await conn.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sks_icd10tm_check_code ON sks_icd10tm_check USING BTREE (code)`);
            } else {
                await conn.execute(`CREATE TABLE IF NOT EXISTS \`sks_icd10tm_check\` (\`code\` VARCHAR(10) NOT NULL, PRIMARY KEY (\`code\`), UNIQUE INDEX \`idx_sks_icd10tm_check_code\` (\`code\`) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            }
        } else if (key === 'drugitems_cancer') {
            if (isPg) {
                await conn.query(`CREATE TABLE IF NOT EXISTS drugitems_cancer (icode VARCHAR(7) NOT NULL, name VARCHAR(250), strength VARCHAR(50), units VARCHAR(50), CONSTRAINT pk_drugitems_cancer PRIMARY KEY (icode))`);
                await conn.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drugitems_cancer_icode ON drugitems_cancer USING BTREE (icode)`);
            } else {
                await conn.execute(`CREATE TABLE IF NOT EXISTS \`drugitems_cancer\` (\`icode\` VARCHAR(7) NOT NULL, \`name\` VARCHAR(250), \`strength\` VARCHAR(50), \`units\` VARCHAR(50), PRIMARY KEY (\`icode\`), UNIQUE INDEX \`idx_drugitems_cancer_icode\` (\`icode\`) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            }
        } else if (key === 'drug_morphine') {
            if (isPg) {
                await conn.query(`CREATE TABLE IF NOT EXISTS drug_morphine (drug_morphine_id SERIAL NOT NULL, icode VARCHAR(7), name VARCHAR(100), strength VARCHAR(50), units VARCHAR(50), CONSTRAINT pk_drug_morphine PRIMARY KEY (drug_morphine_id))`);
                await conn.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drug_morphine_id ON drug_morphine USING BTREE (drug_morphine_id)`);
            } else {
                await conn.execute(`CREATE TABLE IF NOT EXISTS \`drug_morphine\` (\`drug_morphine_id\` INT NOT NULL AUTO_INCREMENT, \`icode\` VARCHAR(7), \`name\` VARCHAR(100), \`strength\` VARCHAR(50), \`units\` VARCHAR(50), PRIMARY KEY (\`drug_morphine_id\`), UNIQUE INDEX \`idx_drug_morphine_id\` (\`drug_morphine_id\`) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            }
        } else {
            if (isPg) await conn.end(); else await conn.end();
            return res.json({ success: false, error: 'key ไม่ถูกต้อง' });
        }

        if (isPg) await conn.end(); else await conn.end();
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ==================== sks_icd10tm_check table ====================
app.post('/api/create-sks-icd10tm-check-table', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`CREATE TABLE IF NOT EXISTS sks_icd10tm_check (code VARCHAR(10) NOT NULL, CONSTRAINT pk_sks_icd10tm_check PRIMARY KEY (code))`);
            await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sks_icd10tm_check_code ON sks_icd10tm_check USING BTREE (code)`);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`CREATE TABLE IF NOT EXISTS \`sks_icd10tm_check\` (\`code\` VARCHAR(10) NOT NULL, PRIMARY KEY (\`code\`), UNIQUE INDEX \`idx_sks_icd10tm_check_code\` (\`code\`) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            await connection.end();
        }
        res.json({ success: true, message: 'สร้างตาราง sks_icd10tm_check สำเร็จ' });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ==================== นำเข้ายามะเร็ง → drugitems_cancer ====================
app.post('/api/import-drugitems-cancer', async (req, res) => {
    try {
        const { host, port, database, user, password, type, rows } = req.body;
        if (!rows || !rows.length) return res.json({ success: false, error: 'ไม่มีข้อมูล' });
        const isPg = type === 'postgresql';
        let inserted = 0, updated = 0;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`CREATE TABLE IF NOT EXISTS drugitems_cancer (icode VARCHAR(7) NOT NULL, name VARCHAR(250), strength VARCHAR(50), units VARCHAR(50), CONSTRAINT pk_drugitems_cancer PRIMARY KEY (icode))`);
            for (const row of rows) {
                const r = await client.query(
                    `INSERT INTO drugitems_cancer (icode, name, strength, units) VALUES ($1,$2,$3,$4) ON CONFLICT (icode) DO UPDATE SET name=EXCLUDED.name, strength=EXCLUDED.strength, units=EXCLUDED.units RETURNING (xmax=0) AS is_insert`,
                    [row.icode, row.name || null, row.strength || null, row.units || null]
                );
                if (r.rows[0]?.is_insert) inserted++; else updated++;
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(`CREATE TABLE IF NOT EXISTS \`drugitems_cancer\` (\`icode\` VARCHAR(7) NOT NULL, \`name\` VARCHAR(250), \`strength\` VARCHAR(50), \`units\` VARCHAR(50), PRIMARY KEY (\`icode\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            for (const row of rows) {
                const [r] = await connection.execute(
                    `INSERT INTO \`drugitems_cancer\` (icode, name, strength, units) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name), strength=VALUES(strength), units=VALUES(units)`,
                    [row.icode, row.name || null, row.strength || null, row.units || null]
                );
                if (r.affectedRows === 1) inserted++;
                else if (r.affectedRows === 2) updated++;
            }
            await connection.end();
        }
        res.json({ success: true, inserted, updated });
    } catch (error) {
        console.error('import-drugitems-cancer error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== C566 Preview: ข้อมูลที่จะ insert Z510/Z511 ====================
app.post('/api/get-c566-z-preview', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo } = req.body;
        const isPg = type === 'postgresql';
        // PostgreSQL: $1/$2 ใช้ซ้ำได้ ส่งแค่ 2 params
        // MySQL: ? ต้องส่ง 4 params
        const buildQueryPg = () => `
            SELECT o.vn,
                (CASE WHEN dot.icd9='9224' OR od2.icd10='9224' THEN 'Z510'
                      WHEN dot.icd9='9925' OR od2.icd10='9925' THEN 'Z511' ELSE '' END) AS icd10_add,
                dot.icd9, od2.icd10 AS icd9_from_ovstdiag, e.name AS er_oper_name, o.hn, o.vsttime, o.vstdate,
                '4' AS diagtype, od1.doctor AS doctor_code, d.name AS doctor
            FROM ovst o
            LEFT OUTER JOIN ovstdiag od1 ON o.vn = od1.vn AND od1.diagtype = '1'
            LEFT OUTER JOIN icd101 icd ON od1.icd10 = icd.code
            LEFT OUTER JOIN doctor_operation dot ON dot.vn = o.vn AND dot.icd9 IN ('9925','9224')
            LEFT OUTER JOIN ovstdiag od2 ON od2.vn = o.vn AND od2.icd10 IN ('9925','9224')
            LEFT OUTER JOIN er_oper_code e ON e.er_oper_code = dot.er_oper_code
            LEFT OUTER JOIN doctor d ON d.code = od1.doctor
            LEFT OUTER JOIN pttype p ON p.pttype = o.pttype
            WHERE o.vstdate BETWEEN $1 AND $2
                AND UPPER(od1.icd10) LIKE 'C%'
                AND p.hipdata_code = 'UCS'
                AND od1.vn NOT IN (
                    SELECT vn FROM ovstdiag
                    WHERE icd10 IN ('Z510','Z511')
                    AND vstdate BETWEEN $1 AND $2
                )
                AND (dot.icd9 IS NOT NULL OR od2.icd10 IS NOT NULL)
            ORDER BY o.vstdate, o.vn
        `;
        const buildQueryMy = () => `
            SELECT o.vn,
                (CASE WHEN dot.icd9='9224' OR od2.icd10='9224' THEN 'Z510'
                      WHEN dot.icd9='9925' OR od2.icd10='9925' THEN 'Z511' ELSE '' END) AS icd10_add,
                dot.icd9, od2.icd10 AS icd9_from_ovstdiag, e.name AS er_oper_name, o.hn, o.vsttime, o.vstdate,
                '4' AS diagtype, od1.doctor AS doctor_code, d.name AS doctor
            FROM ovst o
            LEFT OUTER JOIN ovstdiag od1 ON o.vn = od1.vn AND od1.diagtype = '1'
            LEFT OUTER JOIN icd101 icd ON od1.icd10 = icd.code
            LEFT OUTER JOIN doctor_operation dot ON dot.vn = o.vn AND dot.icd9 IN ('9925','9224')
            LEFT OUTER JOIN ovstdiag od2 ON od2.vn = o.vn AND od2.icd10 IN ('9925','9224')
            LEFT OUTER JOIN er_oper_code e ON e.er_oper_code = dot.er_oper_code
            LEFT OUTER JOIN doctor d ON d.code = od1.doctor
            LEFT OUTER JOIN pttype p ON p.pttype = o.pttype
            WHERE o.vstdate BETWEEN ? AND ?
                AND UPPER(od1.icd10) LIKE 'C%'
                AND p.hipdata_code = 'UCS'
                AND od1.vn NOT IN (
                    SELECT vn FROM ovstdiag
                    WHERE icd10 IN ('Z510','Z511')
                    AND vstdate BETWEEN ? AND ?
                )
                AND (dot.icd9 IS NOT NULL OR od2.icd10 IS NOT NULL)
            ORDER BY o.vstdate, o.vn
        `;
        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQueryPg(), [dateFrom, dateTo]);  // $1/$2 reused → 2 params
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQueryMy(), [dateFrom, dateTo, dateFrom, dateTo]);  // 4 ? → 4 params
            await connection.end();
            rows = r;
        }
        // แปลง Date object เป็น local date string YYYY-MM-DD
        const normVal = v => {
            if (v instanceof Date) {
                const y = v.getFullYear();
                const m = String(v.getMonth()+1).padStart(2,'0');
                const d = String(v.getDate()).padStart(2,'0');
                return `${y}-${m}-${d}`;
            }
            return v;
        };
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=normVal(r[k]); }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('C566 preview error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== C566 Insert: นำเข้า Z510/Z511 (ฟิลครบ) ====================
app.post('/api/insert-c566-z-diag', async (req, res) => {
    try {
        const { host, port, database, user, password, type, records, loginName } = req.body;
        if (!records || !records.length) return res.json({ success: false, error: 'ไม่มีข้อมูลที่เลือก' });

        let staffName = loginName || '';

        // normalize vstdate → YYYY-MM-DD เท่านั้น
        const fmtDate = v => {
            if (!v) return null;
            const s = String(v);
            if (s.includes('T')) return s.split('T')[0];
            if (s.includes(' ')) return s.split(' ')[0];
            return s.slice(0, 10);
        };

        // ฟังก์ชันอัปเดต vn_stat — หาช่อง dx0-dx5 แรกที่ว่าง แล้วใส่ icd10
        const updateVnStat = async (conn, isPg, vn, icd10) => {
            try {
                const DX_FIELDS = ['dx0','dx1','dx2','dx3','dx4','dx5'];
                let row;
                if (isPg) {
                    const r = await conn.query(`SELECT dx0,dx1,dx2,dx3,dx4,dx5 FROM vn_stat WHERE vn=$1 LIMIT 1`, [vn]);
                    row = r.rows[0];
                } else {
                    const [rows] = await conn.execute(`SELECT dx0,dx1,dx2,dx3,dx4,dx5 FROM vn_stat WHERE vn=? LIMIT 1`, [vn]);
                    row = rows[0];
                }
                if (!row) return; // ไม่มี row ใน vn_stat ข้ามไป
                const target = DX_FIELDS.find(f => !row[f] || String(row[f]).trim() === '');
                if (!target) return; // ทุกช่องเต็มแล้ว
                if (isPg) {
                    await conn.query(`UPDATE vn_stat SET ${target}=$1 WHERE vn=$2`, [icd10, vn]);
                } else {
                    await conn.execute(`UPDATE vn_stat SET \`${target}\`=? WHERE vn=?`, [icd10, vn]);
                }
            } catch(e) { /* ไม่ต้อง fail หลัก */ }
        };

        let inserted = 0, failed = 0, errors = [];
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const rec of records) {
                try {
                    const serialResult = await client.query(`SELECT get_serialnumber('ovst_diag_id') AS sid`);
                    const sid = serialResult.rows[0]?.sid;
                    await client.query(
                        `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vsttime, vstdate, diagtype, doctor, hos_guid, staff, update_datetime)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'app',$9,NOW())`,
                        [sid, rec.vn, rec.icd10_add, rec.hn, rec.vsttime, fmtDate(rec.vstdate), rec.diagtype || '4', rec.doctor_code, staffName]
                    );
                    // อัปเดต vn_stat
                    await updateVnStat(client, true, rec.vn, rec.icd10_add);
                    inserted++;
                } catch(e) { failed++; errors.push(`${rec.vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const rec of records) {
                try {
                    await connection.execute(
                        `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vsttime, vstdate, diagtype, doctor, hos_guid, staff, update_datetime)
                         VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,?,?,'app',?,NOW())`,
                        [rec.vn, rec.icd10_add, rec.hn, rec.vsttime, fmtDate(rec.vstdate), rec.diagtype || '4', rec.doctor_code, staffName]
                    );
                    // อัปเดต vn_stat
                    await updateVnStat(connection, false, rec.vn, rec.icd10_add);
                    inserted++;
                } catch(e) { failed++; errors.push(`${rec.vn}: ${e.message}`); }
            }
            await connection.end();
        }
        res.json({ success: true, inserted, failed, errors });
    } catch (error) {
        console.error('C566 insert error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== C566: ผู้ป่วยมะเร็งที่ยังไม่มี Z510/Z511 ====================
app.post('/api/get-c566', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo } = req.body;
        const isPg = type === 'postgresql';
        const [ph1, ph2] = isPg ? ['$1', '$2'] : ['?', '?'];

        const aggFn = isPg
            ? `STRING_AGG(DISTINCT odd.diag_text, ', ')`
            : `GROUP_CONCAT(DISTINCT odd.diag_text SEPARATOR ', ')`;

        const buildQuery = () => `
            SELECT
                o.vstdate AS "วันที่รับบริการ",
                o.hn AS "HN",
                o.vn AS "VN",
                o.oqueue AS "คิวรับบริการ",
                p.cid,
                CONCAT(p.pname, p.fname, ' ', p.lname) AS "ชื่อ-นามสกุล",
                ptt.name AS "สิทธิการรักษา",
                vp.auth_code AS "authen_code",
                od1.icd10 AS "icd10 มะเร็ง",
                icd.name AS "ชื่อicd10 มะเร็ง",
                dot.icd9 AS "icd9",
                e.name AS "หัตถการ",
                (CASE WHEN dot.icd9='9224' THEN 'Z510' WHEN dot.icd9='9925' THEN 'Z511' ELSE '' END) AS "icd10 ที่ต้องลงเพิ่ม",
                d.name AS "แพทย์วินิจฉัย",
                ${aggFn} AS "diag_text"
            FROM ovst o
            LEFT OUTER JOIN patient p ON o.hn = p.hn
            LEFT OUTER JOIN pttype ptt ON o.pttype = ptt.pttype
            LEFT OUTER JOIN visit_pttype vp ON o.vn = vp.vn AND o.pttype = vp.pttype
            LEFT OUTER JOIN ovstdiag od1 ON o.vn = od1.vn AND od1.diagtype = '1'
            LEFT OUTER JOIN icd101 icd ON od1.icd10 = icd.code
            LEFT OUTER JOIN doctor_operation dot ON dot.vn = o.vn AND dot.icd9 IN ('9925','9224')
            LEFT OUTER JOIN er_oper_code e ON e.er_oper_code = dot.er_oper_code
            LEFT OUTER JOIN doctor d ON d.code = od1.doctor
            LEFT OUTER JOIN ovst_doctor_diag odd ON odd.vn = o.vn
            WHERE o.vstdate BETWEEN ${ph1} AND ${ph2}
                AND UPPER(od1.icd10) LIKE 'C%'
                AND ptt.hipdata_code = 'UCS'
                AND od1.vn NOT IN (
                    SELECT vn FROM ovstdiag
                    WHERE icd10 IN ('Z510','Z511')
                    AND vstdate BETWEEN ${ph1} AND ${ph2}
                )
            GROUP BY o.vn, o.vstdate, o.oqueue, o.hn, p.cid,
                CONCAT(p.pname, p.fname, ' ', p.lname),
                ptt.name, vp.auth_code, od1.icd10, icd.name,
                dot.icd9, e.name, d.name
            ORDER BY o.vstdate, o.oqueue
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQuery(), [dateFrom, dateTo]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQuery().replace(/\$1/g,'?').replace(/\$2/g,'?'), [dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            rows = r;
        }
        // แปลง Date object เป็น local date string YYYY-MM-DD
        const normVal = v => {
            if (v instanceof Date) {
                const y = v.getFullYear();
                const m = String(v.getMonth()+1).padStart(2,'0');
                const d = String(v.getDate()).padStart(2,'0');
                return `${y}-${m}-${d}`;
            }
            return v;
        };
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=normVal(r[k]); }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('C566 error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - ตัด walkin คู่ CANCER (visit เดียวกันมีทั้ง nhso_adp_code='WALKIN' และ 'CANCER')
app.post('/api/get-fdh-walkin-ca', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo } = req.body;
        const isPg = type === 'postgresql';
        const [ph1, ph2] = isPg ? ['$1', '$2'] : ['?', '?'];

        const buildQuery = () => `
            SELECT DISTINCT
                op.vstdate AS "วันที่รับบริการ",
                op.hn AS "HN",
                CONCAT(p.pname, p.fname, ' ', p.lname) AS "ชื่อ-นามสกุล",
                op.vn AS "VN"
            FROM opitemrece op
            INNER JOIN patient p ON p.hn = op.hn
            WHERE op.vstdate BETWEEN ${ph1} AND ${ph2}
                AND EXISTS (
                    SELECT 1
                    FROM opitemrece o2
                    JOIN nondrugitems n2 ON n2.icode = o2.icode
                    WHERE o2.vn = op.vn
                        AND o2.vstdate BETWEEN ${ph1} AND ${ph2}
                        AND n2.nhso_adp_code = 'WALKIN'
                )
                AND EXISTS (
                    SELECT 1
                    FROM opitemrece o3
                    JOIN nondrugitems n3 ON n3.icode = o3.icode
                    WHERE o3.vn = op.vn
                        AND o3.vstdate BETWEEN ${ph1} AND ${ph2}
                        AND n3.nhso_adp_code = 'CANCER'
                )
            ORDER BY op.vstdate, op.vn
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQuery(), [dateFrom, dateTo]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQuery().replace(/\$1/g,'?').replace(/\$2/g,'?'), [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            rows = r;
        }
        const normVal = v => {
            if (v instanceof Date) {
                const y = v.getFullYear();
                const m = String(v.getMonth()+1).padStart(2,'0');
                const d = String(v.getDate()).padStart(2,'0');
                return `${y}-${m}-${d}`;
            }
            return v;
        };
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=normVal(r[k]); }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH walkin-ca error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - ลบรายการ WALKIN ออกจาก opitemrece สำหรับ VN ที่เลือก (ใช้กับเมนู ตัด walkin คู่ CA)
app.post('/api/delete-fdh-walkin-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        let deleted = 0, failed = 0, errors = [];
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    await client.query(
                        `DELETE FROM opitemrece WHERE vn = $1 AND icode IN (SELECT icode FROM nondrugitems WHERE nhso_adp_code = 'WALKIN')`,
                        [vn]
                    );
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    await connection.execute(
                        `DELETE FROM opitemrece WHERE vn = ? AND icode IN (SELECT icode FROM nondrugitems WHERE nhso_adp_code = 'WALKIN')`,
                        [vn]
                    );
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }
        res.json({ success: true, deleted, failed, errors });
    } catch (error) {
        console.error('FDH delete walkin items error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - ตัด Refer ที่มี WALKIN หรือ CANCER (visit มี nhso_adp_code='WALKIN' หรือ 'CANCER' และมีรายการใน referout หรือ referin)
app.post('/api/get-fdh-refer-walkin-ca', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo } = req.body;
        const isPg = type === 'postgresql';
        const [ph1, ph2] = isPg ? ['$1', '$2'] : ['?', '?'];

        const aggFn = isPg
            ? `(SELECT STRING_AGG(DISTINCT n.nhso_adp_code, ', ') FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode WHERE o.vn = op.vn AND n.nhso_adp_code IN ('WALKIN','CANCER'))`
            : `(SELECT GROUP_CONCAT(DISTINCT n.nhso_adp_code ORDER BY n.nhso_adp_code SEPARATOR ', ') FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode WHERE o.vn = op.vn AND n.nhso_adp_code IN ('WALKIN','CANCER'))`;

        const buildQuery = () => `
            SELECT DISTINCT
                op.vstdate AS "วันที่รับบริการ",
                op.hn AS "HN",
                CONCAT(p.pname, p.fname, ' ', p.lname) AS "ชื่อ-นามสกุล",
                op.vn AS "VN",
                ${aggFn} AS "nhso_adp_code",
                CASE WHEN EXISTS (SELECT 1 FROM referout ro WHERE ro.vn = op.vn) THEN 'มี' ELSE '-' END AS "referout",
                CASE WHEN EXISTS (SELECT 1 FROM referin ri WHERE ri.vn = op.vn)  THEN 'มี' ELSE '-' END AS "referin"
            FROM opitemrece op
            INNER JOIN patient p ON p.hn = op.hn
            WHERE op.vstdate BETWEEN ${ph1} AND ${ph2}
                AND (
                    EXISTS (
                        SELECT 1
                        FROM opitemrece o2
                        JOIN nondrugitems n2 ON n2.icode = o2.icode
                        WHERE o2.vn = op.vn
                            AND o2.vstdate BETWEEN ${ph1} AND ${ph2}
                            AND n2.nhso_adp_code = 'WALKIN'
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM opitemrece o3
                        JOIN nondrugitems n3 ON n3.icode = o3.icode
                        WHERE o3.vn = op.vn
                            AND o3.vstdate BETWEEN ${ph1} AND ${ph2}
                            AND n3.nhso_adp_code = 'CANCER'
                    )
                )
                AND (
                    EXISTS (SELECT 1 FROM referout ro WHERE ro.vn = op.vn)
                    OR EXISTS  (SELECT 1 FROM referin  ri WHERE ri.vn = op.vn)
                )
            ORDER BY op.vstdate, op.vn
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQuery(), [dateFrom, dateTo]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQuery().replace(/\$1/g,'?').replace(/\$2/g,'?'), [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            rows = r;
        }
        const normVal = v => {
            if (v instanceof Date) {
                const y = v.getFullYear();
                const m = String(v.getMonth()+1).padStart(2,'0');
                const d = String(v.getDate()).padStart(2,'0');
                return `${y}-${m}-${d}`;
            }
            return v;
        };
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=normVal(r[k]); }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH refer-walkin-ca error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - ลบรายการ referout สำหรับ VN ที่เลือก (ใช้กับเมนู ตัด Refer ที่มี WALKIN หรือ CANCER)
app.post('/api/delete-fdh-refer-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        let deleted = 0, failed = 0, errors = [];
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    await client.query(`DELETE FROM referout WHERE vn = $1`, [vn]);
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    await connection.execute(`DELETE FROM referout WHERE vn = ?`, [vn]);
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }
        res.json({ success: true, deleted, failed, errors });
    } catch (error) {
        console.error('FDH delete refer items error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - หา VN ที่มีทั้ง project code ADP30001 และมีรายการยาที่ icode อยู่ในตาราง drug_morphine (ใช้กับเมนู ตัด ADP30001 ที่รับยา Morphine)
app.post('/api/get-fdh-adp-morphine', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo } = req.body;
        const isPg = type === 'postgresql';
        const [ph1, ph2] = isPg ? ['$1', '$2'] : ['?', '?'];

        const buildQuery = () => `
            SELECT DISTINCT
                op.vstdate AS "วันที่รับบริการ",
                op.hn AS "HN",
                CONCAT(p.pname, p.fname, ' ', p.lname) AS "ชื่อ-นามสกุล",
                op.vn AS "VN"
            FROM opitemrece op
            INNER JOIN patient p ON p.hn = op.hn
            WHERE op.vstdate BETWEEN ${ph1} AND ${ph2}
                AND EXISTS (
                    SELECT 1
                    FROM opitemrece o2
                    JOIN nondrugitems n2 ON n2.icode = o2.icode
                    WHERE o2.vn = op.vn
                        AND o2.vstdate BETWEEN ${ph1} AND ${ph2}
                        AND n2.nhso_adp_code = 'ADP30001'
                )
                AND EXISTS (
                    SELECT 1
                    FROM opitemrece o3
                    JOIN drug_morphine dm ON dm.icode = o3.icode
                    WHERE o3.vn = op.vn
                        AND o3.vstdate BETWEEN ${ph1} AND ${ph2}
                )
            ORDER BY op.vstdate, op.vn
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQuery(), [dateFrom, dateTo]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQuery().replace(/\$1/g,'?').replace(/\$2/g,'?'), [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo]);
            await connection.end();
            rows = r;
        }
        const normVal = v => {
            if (v instanceof Date) {
                const y = v.getFullYear();
                const m = String(v.getMonth()+1).padStart(2,'0');
                const d = String(v.getDate()).padStart(2,'0');
                return `${y}-${m}-${d}`;
            }
            return v;
        };
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=normVal(r[k]); }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        console.error('FDH adp-morphine error:', error);
        res.json({ success: false, error: error.message });
    }
});

// FDH - ลบรายการ ADP30001 ออกจาก opitemrece สำหรับ VN ที่เลือก (ใช้กับเมนู ตัด ADP30001 ที่รับยา Morphine)
app.post('/api/delete-fdh-adp-morphine-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        let deleted = 0, failed = 0, errors = [];
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    await client.query(
                        `DELETE FROM opitemrece WHERE vn = $1 AND icode IN (SELECT icode FROM nondrugitems WHERE nhso_adp_code = 'ADP30001')`,
                        [vn]
                    );
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    await connection.execute(
                        `DELETE FROM opitemrece WHERE vn = ? AND icode IN (SELECT icode FROM nondrugitems WHERE nhso_adp_code = 'ADP30001')`,
                        [vn]
                    );
                    deleted++;
                } catch(e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }
        res.json({ success: true, deleted, failed, errors });
    } catch (error) {
        console.error('FDH delete adp-morphine items error:', error);
        res.json({ success: false, error: error.message });
    }
});

// แก้ไข HOSPMAIN/HOSPSUB ของเมนู INS — บันทึกที่ visit_pttype ของ vn+pttype (สิทธิ) ที่ตรงกัน
app.post('/api/update-fdh-ins-hospital', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vn, pttype, hospmain, hospsub } = req.body;
        if (!vn || !pttype) return res.json({ success: false, error: 'ไม่พบ VN หรือสิทธิของรายการนี้' });

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(
                `UPDATE visit_pttype SET hospmain = $1, hospsub = $2 WHERE vn = $3 AND pttype = $4`,
                [hospmain || null, hospsub || null, vn, pttype]
            );
            await client.end();
            res.json({ success: true, updated: result.rowCount });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [result] = await connection.execute(
                `UPDATE visit_pttype SET hospmain = ?, hospsub = ? WHERE vn = ? AND pttype = ?`,
                [hospmain || null, hospsub || null, vn, pttype]
            );
            await connection.end();
            res.json({ success: true, updated: result.affectedRows });
        }
    } catch (error) {
        console.error('FDH update INS hospital error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== Basic Checker Endpoints ====================
// พอร์ตมาจาก hosxp_checker/index.php ทั้งหมด (ของเดิมเป็น PHP ซึ่งเซิร์ฟเวอร์นี้รันไม่ได้)
// ยกมาครบทุกหัวข้อ รวมหมวดค่าใช้จ่ายที่สร้างจากตาราง income
// และตัวเทียบชื่อคอลัมน์สำรอง เพราะ HOSxP แต่ละรุ่นตั้งชื่อคอลัมน์ไม่เหมือนกัน

// ชื่อคอลัมน์มาตรฐาน -> ชื่อที่อาจใช้แทนกันได้ในบางรุ่น
const BC_COL_ALIASES = {
    fname: ['officer_fname', 'first_name', 'name'],
    lname: ['officer_lname', 'last_name'],
    pname: ['officer_pname', 'prefix'],
    name: ['officer_name', 'full_name'],
    loginname: ['officer_login_name', 'login_name', 'username', 'officer_code'],
    officer_group_id: ['officer_group_list_text', 'groupid'],
    home_ward: ['ward_id', 'home_ward_id'],
    location_code: ['room_id', 'location_id'],
    ename: ['doctor_name_en', 'name_en', 'fullname_en', 'doctor_ename'],
    doctor_name_en: ['ename', 'name_en', 'fullname_en'],
    birth_date: ['birthday', 'birthdate', 'dob', 'date_of_birth'],
    active: ['is_active', 'status', 'use_status', 'enabled', 'istatus', 'isuse',
        'officer_active', 'ward_active', 'depcode_active', 'active_status',
        'lab_items_use', 'xray_items_use'],
    officer_active: ['active', 'is_active', 'status', 'enabled', 'isuse'],
    ward_active: ['active', 'is_active', 'status', 'enabled', 'isuse'],
    depcode_active: ['active', 'is_active', 'status', 'enabled', 'isuse'],
    active_status: ['active', 'is_active', 'status', 'enabled', 'isuse'],
    isuse: ['active', 'is_active', 'status', 'use_status', 'enabled', 'active_status'],
    position_id: ['position', 'pos_id', 'doctor_position_id'],
    cid: ['citizen_id', 'national_id', 'id_card'],
    licenseno: ['license_no', 'license_number'],
    provider_type_code: ['provider_type', 'prov_type_code'],
    special: ['speciality', 'specialization'],
    name_th: ['drug_name_th', 'trade_name_th'],
    print_name: ['drug_print_name', 'short_name'],
    strength_name: ['strength', 'drug_strength'],
    dosage_id: ['drug_dosage_id', 'dosage_form_id'],
    tmtpp_code: ['tmt_code', 'tmt_pp_code'],
    tptmt_code: ['tpt_code'],
    generic_id: ['drug_generic_id', 'gp_code'],
    color: ['drug_color', 'pill_color'],
    sickness_name_th: ['indication_th', 'use_for_th'],
    sickness_name_en: ['indication_en', 'use_for_en'],
    important_drug: ['is_important', 'essential_drug'],
    licenseno_standard: ['standard_code', 'drug_license_standard'],
    adptype: ['adp_type', 'adptype_code', 'adp_type_id'],
    adpcode: ['adp_code', 'adp_item_code'],
    sss_reimburse: ['sss_claim', 'reimburse_sss', 'sss_reimbursement', 'claim_sss'],
    eclaim_group: ['eclaim_code', 'e_claim_group', 'eclaim_group_code', 'e_claim_code'],
    lab_items_name: ['lab_name', 'item_name'],
    lab_unit: ['unit', 'lab_items_unit'],
    lab_group_code: ['lab_group', 'group_code'],
    lab_normal_value: ['normal_value', 'ref_value'],
    lab_critical_value: ['critical_value', 'panic_value'],
    lis_code: ['lis_item_code', 'external_code'],
    xray_group_code: ['xray_group', 'group_code'],
    when_bill: ['billing_time', 'bill_when'],
    ward_name: ['name'],
    clinic_name: ['name'],
    send_report: ['send_43', 'report_flag'],
    chronic: ['is_chronic', 'chronic_flag'],
    appoint_day: ['appoint_days', 'appointment_day'],
    bed_code: ['code'],
    bed_name: ['name'],
    pttype_group_id: ['pttype_group', 'group_id'],
    grouper_version: ['grouper_ver', 'drg_grouper_version'],
    icd9sname: ['short_name', 'icd9_short_name', 'name'],
    icd9name: ['icd9_name', 'icd9code', 'icd9_code'],
    icd9_type_id: ['icd9type_id', 'oper_type_id'],
    checkup_group_name: ['name', 'group_name'],
    company_id: ['org_id', 'organization_id'],
    vaccine_name: ['name', 'vaccine_item_name'],
    lot_no: ['lot_number', 'batch_no'],
    food_name: ['name', 'food_item_name'],
    food_type_id: ['type_id', 'food_type'],
    meal_id: ['meal', 'meal_type_id'],
    cc_name: ['name', 'chief_complaint'],
    hpi_name: ['name', 'hpi_text'],
    pe_name: ['name', 'pe_text'],
    istatus: ['use_status', 'active', 'is_active', 'drug_status', 'status', 'enabled'],
    use_status: ['istatus', 'active', 'is_active', 'drug_status', 'status', 'enabled'],
    bill_group_code: ['bill_group', 'billing_group_code', 'billgroup_code'],
    druguse2_name: ['name', 'druguse_name'],
    druguse3_id: ['druguse_id', 'mode3_id'],
    druguse_name: ['name', 'druguse2_name'],
    drugunit: ['unit', 'drug_unit'],
    frequency: ['freq', 'drug_frequency'],
    drugtime: ['time', 'drug_time'],
    dose: ['drug_dose', 'dosage'],
    officer_group_name: ['name', 'group_name'],
};

const BC_ALLOWED_TABLES = new Set([
    'doctor', 'officer', 'opduser', 'officer_group', 'officer_hospital_department', 'officer_department',
    'pttype', 'pttype_service_charge', 'kskdepartment', 'clinic', 'spclty', 'ward', 'roomno', 'bedno', 'bed',
    'drugitems', 'nondrugitems', 'nondrugitems_sks_bc', 'labitems', 'lab_items', 'xrayitems', 'xray_items', 'xray_form_head',
    'blb_blood_items', 'er_oper_code', 'ipt_oper_code',
    'operation_item', 'operation_anes_oper',
    'druguse', 'druguse2', 'drugusage', 'income',
    'icd9operitem', 'physic_items', 'dttm',
    'checkup_group', 'vaccine_item', 'vaccine_lot',
    'nutrition_food_type', 'nutrition_food_sub_type', 'nutrition_food', 'nutrition_food_supply',
    'nutrition_food_sub_day', 'nutrition_food_day', 'nutrition_food_disease', 'nutrition_food_special',
    'nutri_consult_item', 'nutri_consult_screen_title', 'nutri_consult_report_title', 'nutri_consult_sub_type',
    'cc_text', 'hpi_text', 'pe_text',
    'health_med_operation_item',
]);

const BC_STATUS_CANDIDATES = ['officer_active', 'isuse', 'istatus', 'use_status', 'active', 'is_active', 'status', 'enabled'];

const BC_CODE_PRIORITY = {
    doctor: ['doctor_code', 'code'],
    officer: ['officer_login_name', 'officer_id'],
    pttype: ['pttype', 'pcode'],
    kskdepartment: ['depcode', 'department_id', 'id'],
    clinic: ['clinic', 'code'],
    spclty: ['spclty', 'code'],
    ward: ['ward', 'code'],
    roomno: ['roomno', 'code'],
    bedno: ['bedno', 'bed_id', 'id'],
    bed: ['bed_code', 'code'],
    drugitems: ['icode', 'code'],
    nondrugitems: ['icode', 'code'],
    labitems: ['lab_items_code', 'code'],
    xrayitems: ['xray_items_code', 'code'],
    xray_items: ['xray_items_code', 'code'],
    xray_form_head: ['xray_form_head_id', 'id'],
    blb_blood_items: ['blb_blood_items_code', 'code', 'id'],
    er_oper_code: ['er_oper_code_id', 'code', 'id'],
    ipt_oper_code: ['ipt_oper_code_id', 'code', 'id'],
    operation_item: ['operation_item_id', 'code', 'id'],
    operation_anes_oper: ['operation_anes_oper_id', 'code', 'id'],
    dttm: ['dttm_id', 'code', 'id'],
    physic_items: ['physic_items_id', 'code', 'id'],
    nutrition_food_type: ['nutrition_food_type_id', 'id'],
    nutrition_food_sub_type: ['nutrition_food_sub_type_id', 'id'],
    nutrition_food: ['nutrition_food_id', 'id'],
    nutrition_food_supply: ['nutrition_food_supply_id', 'id'],
    nutrition_food_sub_day: ['nutrition_food_sub_day_id', 'id'],
    nutrition_food_day: ['nutrition_food_day_id', 'id'],
    nutrition_food_disease: ['nutrition_food_disease_id', 'id'],
    nutrition_food_special: ['nutrition_food_special_id', 'id'],
    nutri_consult_item: ['nutri_consult_item_id', 'id'],
    nutri_consult_screen_title: ['nutri_consult_screen_title_id', 'id'],
    nutri_consult_report_title: ['nutri_consult_report_title_id', 'id'],
    nutri_consult_sub_type: ['nutri_consult_sub_type_id', 'id'],
    druguse: ['druguse_id', 'id'],
    druguse2: ['druguse2_id', 'id'],
    drugusage: ['code', 'drugusage_id', 'id'],
    officer_group: ['officer_group_id', 'id'],
    officer_hospital_department: ['officer_id', 'id'],
    officer_department: ['officer_id', 'id'],
    pttype_service_charge: ['pttype', 'id'],
    checkup_group: ['checkup_group_id', 'id'],
    vaccine_item: ['vaccine_id', 'code'],
    vaccine_lot: ['lot_no', 'id'],
    food_item: ['food_id', 'code'],
    health_med_operation_item: ['health_med_operation_item_id', 'id'],
    lab_items: ['lab_items_code', 'lab_items_id', 'id'],
};

function bcIncomeIcon(name) {
    const n = String(name || '');
    const has = s => n.indexOf(s) >= 0;
    if (has('ห้อง') || has('อาหาร')) return '🍽️';
    if (has('อวัยวะเทียม') || has('อุปกรณ์บำบัด')) return '🦾';
    if (has('ยากลับบ้าน')) return '🏠';
    if (has('ยานอกบัญชี') || has('ยานอก')) return '💉';
    if (has('ยาสมุนไพร') || has('สมุนไพร')) return '🌿';
    if (has('ยา') || has('บัญชียา')) return '💊';
    if (has('เวชภัณฑ์')) return '🩹';
    if (has('โลหิต') || has('เลือด')) return '🩸';
    if (has('รังสี')) return '☢️';
    if (has('เทคนิคการแพทย์') || has('พยาธิ')) return '🔬';
    if (has('วินิจฉัย') || has('วิธีพิเศษ')) return '🏷️';
    if (has('อุปกรณ์') || has('เครื่องมือ')) return '🔧';
    if (has('หัตถการ') || has('วิสัญญี')) return '⚕️';
    if (has('พยาบาล')) return '👩‍⚕️';
    if (has('ทันต')) return '🦷';
    if (has('กายภาพ') || has('เวชกรรมฟื้นฟู')) return '🤸';
    if (has('ฝังเข็ม') || has('โรคศิลปะ')) return '🪡';
    if (has('แพทย์แผนไทย') || has('แผนไทย')) return '🌿';
    if (has('ธรรมเนียม') || has('ร่วมจ่าย')) return '💳';
    if (has('ใบรับรองแพทย์') || has('ตรวจร่างกาย')) return '📋';
    if (has('ส่งเสริม') || has('ป้องกัน')) return '🛡️';
    if (has('สารอาหาร') || has('เส้นเลือด')) return '🫀';
    return '💰';
}

// เครื่องมือตรวจที่ผูกกับคอนเนกชันหนึ่ง ๆ (ตรงกับ chk / chkLinked / wCol / cntTbl ของ PHP)
function bcTools(conn, dbType) {
    const isPg = dbType === 'postgresql';
    const QI = n => isPg ? '"' + String(n).replace(/"/g, '""') + '"'
                         : '`' + String(n).replace(/`/g, '``') + '`';
    const Q = v => "'" + String(v).replace(/'/g, "''") + "'";

    async function run(sql) {
        if (isPg) {
            const r = await conn.query(sql);
            return { rows: r.rows || [], fields: r.fields || [] };
        }
        const [rows, fields] = await conn.query(sql);
        return { rows: rows || [], fields: fields || [] };
    }

    // เก็บเป็น Promise ไม่ใช่ผลลัพธ์ หลายคำสั่งที่ยิงพร้อมกันจะได้ไม่ probe ตารางเดิมซ้ำ
    const colCache = new Map();
    function getCols(tbl) {
        if (!colCache.has(tbl)) {
            colCache.set(tbl, run('SELECT * FROM ' + QI(tbl) + ' LIMIT 0')
                .then(r => {
                    const cols = (r.fields || []).map(f => String(f.name).toLowerCase());
                    return cols.length ? cols : ['__exists__'];
                })
                .catch(() => false));   // false = ไม่มีตารางนี้
        }
        return colCache.get(tbl);
    }

    async function resolveCol(tbl, col) {
        const cols = await getCols(tbl);
        if (cols === false) return null;
        if (cols.indexOf(String(col).toLowerCase()) >= 0) return col;
        for (const a of (BC_COL_ALIASES[col] || [])) {
            if (cols.indexOf(String(a).toLowerCase()) >= 0) return a;
        }
        return null;
    }

    // wCol — คืนเงื่อนไข col = val ถ้าหาคอลัมน์เจอ ไม่เจอคืน 1=1 (ไม่กรอง)
    async function W(tbl, col, val) {
        const cols = await getCols(tbl);
        if (cols === false) return '1=1';
        const cands = [col].concat(BC_COL_ALIASES[col] || []);
        for (const c of cands) {
            if (cols.indexOf(String(c).toLowerCase()) >= 0) {
                return QI(c) + ' = ' + (/^-?\d+(\.\d+)?$/.test(String(val)) ? val : Q(val));
            }
        }
        return '1=1';
    }

    // chk — ตรวจว่าคอลัมน์หนึ่งกรอกครบกี่แถว
    async function C(tbl, col, lbl, wh, note, extraNulls) {
        wh = wh || '1=1';
        note = note || '';
        extraNulls = extraNulls || [];
        const r = { lbl, note, tbl, col, wh, tot: 0, ok: 0, err: null, skip: false };

        const resolved = await resolveCol(tbl, col);
        if (resolved === null) {
            r.skip = true;
            r.note = (note ? note + ' · ' : '') + 'ไม่พบคอลัมน์ในฐานข้อมูลนี้';
            return r;
        }
        r.col = resolved;

        try {
            const nulls = [''].concat(extraNulls);
            const qcol = QI(resolved);
            const castCol = isPg ? qcol + '::text' : qcol;
            const empty = qcol + ' IS NULL OR ' + castCol + ' IN (' + nulls.map(Q).join(',') + ')';
            const sql = 'SELECT COUNT(*) AS tot, SUM(CASE WHEN (' + empty + ') THEN 0 ELSE 1 END) AS ok'
                      + ' FROM ' + QI(tbl) + ' WHERE ' + wh;
            const row = (await run(sql)).rows[0] || {};
            r.tot = parseInt(row.tot, 10) || 0;
            r.ok = parseInt(row.ok, 10) || 0;
            if (extraNulls.length) {
                // ให้หน้ารายละเอียดใช้ WHERE ชุดนี้ตรง ๆ ผ่านรหัส _raw_
                r.wh = '(' + wh + ') AND (' + empty + ')';
                r.col = '_raw_';
            }
        } catch (e) {
            r.err = e.message;
        }
        return r;
    }

    // chkLinked — ตรวจว่าแถวในตารางหลักมีข้อมูลผูกอยู่ในอีกตารางหรือไม่
    async function CL(mainTbl, mainWhere, joinTbl, joinKey, chkCol, lbl, emptyVals) {
        const r = { lbl, note: '', tbl: mainTbl, col: '_raw_', wh: '1=2', tot: 0, ok: 0, err: null, skip: false };
        try {
            const qMain = QI(mainTbl), qJoin = QI(joinTbl);
            let okSubq;
            if (chkCol === null || chkCol === undefined) {
                okSubq = 'SELECT ' + joinKey + ' FROM ' + qJoin;
            } else {
                const vals = Array.from(new Set((emptyVals || ['']).concat([''])));
                const qc = isPg ? '"' + chkCol + '"' : '`' + chkCol + '`';
                const castC = isPg ? qc + '::text' : 'CAST(' + qc + ' AS CHAR)';
                const notEmpty = qc + ' IS NOT NULL AND ' + castC + ' NOT IN (' + vals.map(Q).join(',') + ')';
                okSubq = 'SELECT ' + joinKey + ' FROM ' + qJoin + ' WHERE ' + notEmpty;
            }
            const sql = 'SELECT (SELECT COUNT(*) FROM ' + qMain + ' WHERE ' + mainWhere + ') AS tot,'
                      + ' (SELECT COUNT(*) FROM ' + qMain + ' WHERE ' + mainWhere + ' AND ' + joinKey + ' IN (' + okSubq + ')) AS ok';
            const row = (await run(sql)).rows[0] || {};
            r.tot = parseInt(row.tot, 10) || 0;
            r.ok = parseInt(row.ok, 10) || 0;
            r.wh = mainWhere + ' AND ' + joinKey + ' NOT IN (' + okSubq + ')';
        } catch (e) {
            r.err = e.message;
        }
        return r;
    }

    // cntTbl — นับจำนวนแถว ถ้าไม่มีตารางคืน -1
    async function CNT(tbl, wh) {
        const cols = await getCols(tbl);
        if (cols === false) return -1;
        try {
            const row = (await run('SELECT COUNT(*) AS c FROM ' + QI(tbl) + ' WHERE ' + (wh || '1=1'))).rows[0] || {};
            return parseInt(row.c !== undefined ? row.c : row.count, 10) || 0;
        } catch (e) { return -1; }
    }

    return { isPg, QI, Q, run, getCols, resolveCol, W, C, CL, CNT };
}

// POST /api/basic-checker/run
app.post('/api/basic-checker/run', async (req, res) => {
    const { host, port, database, user, password, type } = req.body;
    let conn = null;
    try {
        if (type === 'postgresql') {
            conn = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 15000 });
            await conn.connect();
            await conn.query('SET statement_timeout = 180000').catch(() => {});
        } else {
            conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
        }

        const T = bcTools(conn, type);
        const { QI, Q, C, CL, CNT, W, isPg } = T;
        const sections = [];
        const badge = (rows, code) => rows.map(r => Object.assign(r, { badge: code }));
        const info = r => Object.assign(r, { info: true });

        // 1. บุคลากรทางการแพทย์
        const wd1 = await W('doctor', 'active', 'Y');
        const wd1_ename = wd1 + ' AND position_id IN (1,2,11)';
        sections.push({ id: 'doctor', lbl: '1. บุคลากรทางการแพทย์', icon: '👨‍⚕️', rows: await Promise.all([
            C('doctor', 'name', 'คำนำหน้า-ชื่อ-นามสกุล', wd1, 'ส่งออก 43 แฟ้ม'),
            C('doctor', 'pname', 'คำนำหน้า', wd1),
            C('doctor', 'fname', 'ชื่อ', wd1),
            C('doctor', 'lname', 'นามสกุล', wd1),
            C('doctor', 'ename', 'ชื่อภาษาอังกฤษ', wd1_ename, 'แพทย์/ทันตแพทย์/เภสัชกร (position_id 1,2,11)'),
            C('doctor', 'licenseno', 'เลขใบประกอบวิชาชีพ', wd1),
            C('doctor', 'provider_type_code', 'Provider', wd1),
            C('doctor', 'position_id', 'ตำแหน่ง', wd1),
            C('doctor', 'cid', 'เลขบัตรประชาชน (CID)', wd1),
            C('doctor', 'active', 'สถานะ', wd1),
            C('doctor', 'birth_date', 'วันเกิด', wd1, '', ['0000-00-00']),
        ]) });

        // 2. Login การใช้งานโปรแกรม
        const wd2 = await W('officer', 'officer_active', 'Y');
        sections.push({ id: 'login', lbl: '2. Login การใช้งานโปรแกรม', icon: '🔑', rows: await Promise.all([
            C('officer', 'officer_login_name', 'User (Login Name)', wd2),
            C('officer', 'officer_name', 'ชื่อ-นามสกุล', wd2),
            C('officer', 'officer_group_list_text', 'กลุ่มสิทธิการใช้งาน', wd2),
            C('officer', 'officer_doctor_code', 'รหัสบุคลากร', wd2),
            C('officer', 'officer_active', 'สถานะ', wd2),
            C('officer', 'officer_cid', 'เลขที่บัตรประชาชน', wd2),
            C('officer_hospital_department', 'officer_id', 'สาขา'),
            C('officer_department', 'officer_id', 'ห้องทำงาน'),
        ]) });

        // 3. User Group
        const og = await CNT('officer_group');
        const ogm = await CNT('officer_group_module_access');
        const ogt = await CNT('officer_group_task_access');
        sections.push({
            id: 'ugroup', lbl: '3. User Group', icon: '👥',
            counts: [
                { lbl: 'officer_group', cnt: og, note: 'จำนวน Group' },
                { lbl: 'officer_group_module_access', cnt: ogm, note: 'Module Access ที่กำหนด' },
                { lbl: 'officer_group_task_access', cnt: ogt, note: 'Task Access ที่กำหนด' },
            ],
            rows: await Promise.all([
                C('officer_group', 'officer_group_name', 'ชื่อกลุ่ม'),
            ])
        });

        // 4. สิทธิการรักษาของผู้ป่วย
        const wd4 = await W('pttype', 'isuse', 'Y');
        const wd4_noexp = wd4 + ' AND ' + QI('noexpire') + " = 'N'";
        const wd4_sks = wd4 + ' AND ' + QI('hipdata_code') + " IN ('OFC','SSS')";
        const likeNot = isPg ? 'NOT ILIKE' : 'NOT LIKE';
        const wd4_sks_nohealth = wd4_sks + ' AND ' + QI('name') + ' ' + likeNot + " '%ตรวจสุขภาพ%'";
        sections.push({ id: 'pttype', lbl: '4. สิทธิการรักษาของผู้ป่วย', icon: '🏥', rows: await Promise.all([
            C('pttype', 'name', 'ชื่อสิทธิ', wd4),
            C('pttype', 'pcode', 'สิทธิมาตรฐาน', wd4),
            C('pttype', 'paidst', 'การชำระเงิน', wd4),
            C('pttype', 'isuse', 'สถานะ', wd4),
            C('pttype', 'pttype_price_policy_type_id', 'ผังค่าบริการ', wd4),
            C('pttype', 'pttype_price_group_id', 'กลุ่มค่าบริการ', wd4),
            C('pttype', 'hipdata_code', 'รหัสมาตรฐาน INSCL', wd4),
            C('pttype', 'nhso_code', 'รหัสมาตรฐาน สปสช.', wd4),
            C('pttype', 'grouper_release', 'ใช้ Grouper Version', wd4),
            C('pttype', 'sks_benefit_plan_type_id', 'Benefit plan สกส. (เฉพาะ OFC/SSS)', wd4_sks, 'เช็คเฉพาะ hipdata_code IN OFC,SSS'),
            C('pttype', 'noexpire', 'วันหมดอายุต้องใส่ (เฉพาะ noexpire=N)', wd4_noexp, 'เช็คเฉพาะ noexpire=N'),
            C('pttype', 'print_presc_ned', 'ระบุเหตุผลยานอกบัญชี (เฉพาะ OFC/SSS ยกเว้นตรวจสุขภาพ)', wd4_sks_nohealth, 'เช็คเฉพาะ OFC/SSS ยกเว้นชื่อมีคำว่าตรวจสุขภาพ', ['N']),
            C('pttype', 'finance_round_money', 'ปัดเศษ=N (ปกส/ขรก เฉพาะ OFC/SSS)', wd4_sks, 'เช็คเฉพาะ hipdata_code IN OFC,SSS', ['Y']),
            C('pttype_service_charge', 'pttype', 'ค่าธรรมเนียมสิทธิอัตโนมัติ'),
        ]) });

        // 5. ห้องตรวจ / คลินิก / แผนก
        const wd5k = await W('kskdepartment', 'depcode_active', 'Y');
        const wd5c = await W('clinic', 'active_status', 'Y');
        const wd5s = await W('spclty', 'active_status', 'Y');
        sections.push({ id: 'clinic', lbl: '5. ห้องตรวจ / คลินิก / แผนก', icon: '🏨', rows: await Promise.all([
            C('kskdepartment', 'department', '[ห้องตรวจ] ชื่อห้อง', wd5k),
            C('kskdepartment', 'hospital_department_id', '[ห้องตรวจ] สาขา', wd5k),
            C('kskdepartment', 'spclty', '[ห้องตรวจ] แผนก', wd5k),
            C('kskdepartment', 'depcode_active', '[ห้องตรวจ] เปิดใช้งาน', wd5k),
            C('clinic', 'name', '[คลินิก] ชื่อคลินิก', wd5c),
            C('clinic', 'hosxp_clinic_type_id', '[คลินิก] ประเภทโรค', wd5c),
            C('clinic', 'chronic', '[คลินิก] เป็นโรคเรื้อรังหรือไม่', wd5c),
            C('clinic', 'app_limit_qty', '[คลินิก] จำกัดวันนัดตามวันของคลินิก', wd5c),
            C('clinic', 'no_export', '[คลินิก] ส่ง 43 แฟ้มหรือไม่', wd5c),
            C('clinic', 'active_status', '[คลินิก] เปิดใช้งาน', wd5c),
            C('spclty', 'name', '[แผนก] ชื่อแผนก', wd5s),
            C('spclty', 'no_export_43', '[แผนก] ส่ง 43 แฟ้มหรือไม่', wd5s),
            C('spclty', 'no_service_charge', '[แผนก] การคิดค่าธรรมเนียมอัตโนมัติ', wd5s),
            C('spclty', 'active_status', '[แผนก] เปิดใช้งาน', wd5s),
        ]) });

        // 6. ตึก / ห้อง / เตียง ผู้ป่วยใน
        const wd6w = await W('ward', 'ward_active', 'Y');
        const wd6r = await W('roomno', 'active', 'Y');
        sections.push({ id: 'ward', lbl: '6. ตึก / ห้อง / เตียง ผู้ป่วยใน', icon: '🛏️', rows: await Promise.all([
            C('ward', 'name', '[ตึก] ชื่อตึก', wd6w),
            C('ward', 'spclty', '[ตึก] แผนก', wd6w),
            C('ward', 'ward_active', '[ตึก] เปิดใช้งาน', wd6w),
            C('roomno', 'name', '[ห้อง] ชื่อห้อง', wd6r),
            C('roomno', 'roomtype', '[ห้อง] ประเภทห้อง', wd6r),
            C('roomno', 'ward', '[ห้อง] ตึก (ยกเว้น roomtype=6)', (wd6r !== '1=1' ? wd6r + ' AND ' : '') + 'roomtype <> 6'),
            C('bedno', 'roomno', '[เตียง] ห้อง'),
            C('bedno', 'bed_status_type_id', '[เตียง] สถานะเตียง'),
            C('bedno', 'bedtype', '[เตียง] ประเภทเตียง (ยกเว้น bed_status_type_id=3)', 'bed_status_type_id <> 3'),
            C('bedno', 'room_charge_icode', '[เตียง] ค่าบริการอัตโนมัติ (bed_status_type_id=1 ยกเว้น roomtype=5)', 'bed_status_type_id = 1 AND roomno NOT IN (SELECT roomno FROM roomno WHERE roomtype = 5)'),
        ]) });

        // ตัวช่วยสร้าง WHERE ตรวจยาควบคุมจากชื่อยา (ใช้ในหมวด 03/17)
        const likeOp = isPg ? 'ILIKE' : 'LIKE';
        const buildCtrlWhere = (names, baseWhere) => {
            const parts = [];
            names.forEach(n => {
                const v = Q('%' + n + '%');
                parts.push('generic_name ' + likeOp + ' ' + v);
                parts.push('name ' + likeOp + ' ' + v);
                parts.push('thai_name ' + likeOp + ' ' + v);
            });
            const nameWhere = '(' + parts.join(' OR ') + ')';
            return baseWhere !== '1=1' ? baseWhere + ' AND ' + nameWhere : nameWhere;
        };

        // 8. วิธีใช้ยา Mode2
        const dw8 = await W('drugusage', 'status', 'Y');
        sections.push({ id: 'mode2', lbl: '8. วิธีใช้ยา Mode2', icon: '📋', rows: await Promise.all([
            C('drugusage', 'code', 'Code', dw8),
            C('drugusage', 'status', 'เปิดใช้งาน', dw8),
            C('drugusage', 'doctor_use', 'ติ๊กใช้สำหรับแพทย์', dw8),
            C('drugusage', 'shortlist', 'Short List', dw8),
            C('drugusage', 'common_name', 'Common Name', dw8),
            C('drugusage', 'dosageform', 'Dosage Form', dw8),
            C('drugusage', 'name1', 'วิธีใช้ภาษาไทย (name1)', dw8),
            C('drugusage', 'ename1', 'วิธีใช้ภาษาอังกฤษ (ename1)', dw8),
            C('drugusage', 'opi_usage_code', 'Dispense Mode Link', dw8),
            C('drugusage', 'use_opi_mode2', 'ติ๊กบังคับใช้วิธีใช้ mode2', dw8),
        ]) });

        // 9. วิธีใช้ยา Mode3
        const wd9 = await W('druguse', 'isuse', 'Y');
        sections.push({ id: 'mode3', lbl: '9. วิธีใช้ยา Mode3', icon: '📋', rows: await Promise.all([
            C('druguse', 'druguse_name', 'วิธีใช้', wd9),
            C('druguse', 'drugunit', 'หน่วย', wd9),
            C('druguse', 'frequency', 'ความถี่', wd9),
            C('druguse', 'drugtime', 'เวลา', wd9),
            C('druguse', 'dose', 'Dose', wd9),
        ]) });

        // 10+. หมวดค่าใช้จ่าย — สร้างจากตาราง income อัตโนมัติ (ต่าง รพ. ต่างหมวด)
        const dw = await W('drugitems', 'istatus', 'Y');
        let incomeRows = [];
        try {
            incomeRows = (await T.run('SELECT income, name FROM income ORDER BY income')).rows;
        } catch (e) {
            try {
                incomeRows = (await T.run(
                    "SELECT DISTINCT income::text AS income, income::text AS name FROM nondrugitems WHERE income IS NOT NULL ORDER BY income"
                )).rows;
            } catch (e2) { incomeRows = []; }
        }

        let billSecNum = 10;
        const drugIncomeCheck = { '03': 'ยาในบัญชียาหลักแห่งชาติ', '17': 'ยานอกบัญชียาหลักแห่งชาติ' };
        const wStatusNd = await W('nondrugitems', 'istatus', 'Y');
        const wExcludeNd = isPg ? "name NOT ILIKE '%ส่วนเกิน%'" : "name NOT LIKE '%ส่วนเกิน%'";

        for (const ir of incomeRows) {
            let code = String(ir.income === null || ir.income === undefined ? '' : ir.income).trim();
            const nm = String(ir.name === null || ir.name === undefined ? code : ir.name).trim();
            if (code === '') continue;
            if (['04', '20'].indexOf(code) >= 0) continue;
            if (nm.indexOf('ส่วนเกิน') >= 0) continue;
            if (/^\d+$/.test(code) && code.length < 2) code = code.padStart(2, '0');

            const codeInt = String(parseInt(code, 10));
            const wBill = isPg ? "income::text IN (" + Q(code) + "," + Q(codeInt) + ")"
                               : "income IN (" + Q(code) + "," + Q(codeInt) + ")";
            const w = (wStatusNd !== '1=1') ? wBill + ' AND ' + wStatusNd + ' AND ' + wExcludeNd
                                            : wBill + ' AND ' + wExcludeNd;

            const sec = {
                id: 'bill' + code,
                lbl: billSecNum + '. หมวด ' + nm,
                icon: bcIncomeIcon(nm),
                rows: badge(await Promise.all([
                    C('nondrugitems', 'income', 'หมวดค่ารักษาพยาบาล', w),
                    C('nondrugitems', 'name', 'ชื่อภาษาไทย', w),
                    C('nondrugitems', 'ename', 'ชื่อภาษาอังกฤษ', w),
                    C('nondrugitems', 'price', 'ราคาขาย', w, '', ['0', '0.00']),
                    ...(['03', '04', '17', '20'].indexOf(code) >= 0
                        ? [C('nondrugitems', 'unitcost', 'ราคาทุน', w, '', ['0', '0.00'])] : []),
                    C('nondrugitems', 'billcode', 'Billcode', w),
                    C('nondrugitems', 'nhso_adp_type_id', 'ADP Type', w),
                    C('nondrugitems', 'nhso_adp_code', 'ADP Code', w),
                    C('nondrugitems', 'enable_sks_opd', 'ส่งเบิก สกส. OPD', w),
                    C('nondrugitems', 'enable_sks_ipd', 'ส่งเบิก สกส. IPD', w),
                    C('nondrugitems', 'istatus', 'เปิดใช้งาน', w),
                    C('nondrugitems', 'unit', 'หน่วย', w),
                    C('nondrugitems', 'no_remed', 'ไม่ Remed', w),
                ]), code)
            };

            // หมวด 01/02 — ตรวจการตั้งค่าเบิกตามสิทธิ (nondrugitems_sks_bc) เพิ่ม
            if (['01', '02'].indexOf(code) >= 0) {
                sec.rows = sec.rows.concat(await Promise.all([
                    CL('nondrugitems', w, 'nondrugitems_sks_bc', 'icode', null, '[สกส.] ตั้งค่าการเบิกตามสิทธิ'),
                    CL('nondrugitems', w, 'nondrugitems_sks_bc', 'icode', 'income', '[สกส.] หมวดค่ารักษาพยาบาล'),
                    CL('nondrugitems', w, 'nondrugitems_sks_bc', 'icode', 'bill_code', '[สกส.] Bill Code'),
                    CL('nondrugitems', w, 'nondrugitems_sks_bc', 'icode', 'claim_amount', '[สกส.] ยอดเบิกได้', ['0', '0.00']),
                    CL('nondrugitems', w, 'nondrugitems_sks_bc', 'icode', 'rev_date', '[สกส.] rev_date', ['0000-00-00']),
                ]));
            }

            // หมวด 18 ค่าธรรมเนียมร่วมจ่าย — ตรวจเฉพาะ 4 ช่อง
            if (code === '18') {
                sec.rows = badge(await Promise.all([
                    C('nondrugitems', 'income', 'หมวดค่ารักษาพยาบาล', w),
                    C('nondrugitems', 'name', 'ชื่อภาษาไทย', w),
                    C('nondrugitems', 'ename', 'ชื่อภาษาอังกฤษ', w),
                    C('nondrugitems', 'price', 'ราคาขาย', w, '', ['0', '0.00']),
                ]), code);
            }

            // หมวด 03 / 17 — ต่อรายการตรวจของ drugitems เข้าในหัวข้อเดียวกัน
            if (drugIncomeCheck[code]) {
                sec.hide_zero = true;
                const wInc = isPg ? "income::text IN (" + Q(code) + "," + Q(codeInt) + ")"
                                  : "income IN (" + Q(code) + "," + Q(codeInt) + ")";
                const wDrugInc = dw !== '1=1' ? dw + ' AND ' + wInc : wInc;
                const wTTMT = wDrugInc + ' AND sks_product_category_id IN (SELECT sks_product_category_id FROM sks_product_category WHERE name '
                    + likeOp + " '%แผนไทย%')";
                sec.rows = sec.rows.concat(await Promise.all([
                    C('drugitems', 'name', '[ยา] ชื่อการค้า', wDrugInc),
                    C('drugitems', 'trade_name', '[ยา] ชื่อยา (trade_name)', wDrugInc),
                    C('drugitems', 'strength', '[ยา] ความแรง/Strength', wDrugInc),
                    C('drugitems', 'units', '[ยา] หน่วยนับ', wDrugInc),
                    C('drugitems', 'dosageform', '[ยา] รูปแบบยา', wDrugInc),
                    C('drugitems', 'generic_name', '[ยา] ชื่อสามัญ', wDrugInc),
                    C('drugitems', 'name_print', '[ยา] ชื่อพิมพ์', wDrugInc),
                    C('drugitems', 'drugaccount', '[ยา] บัญชียา', wDrugInc),
                    C('drugitems', 'drug_control_type_id', '[ยา] ประเภทควบคุม', wDrugInc),
                    C('drugitems', 'tmt_gp_code', '[ยา] รหัส TMT GP', wDrugInc),
                    C('drugitems', 'tmt_tp_code', '[ยา] รหัส TMT TP', wDrugInc),
                    C('drugitems', 'ttmt_code', '[ยา] รหัส TTMT (เฉพาะยาแผนไทย)', wTTMT),
                    C('drugitems', 'thai_name', '[ยา] ชื่อภาษาไทย', wDrugInc),
                    C('drugitems', 'sks_product_category_id', '[ยา] ประเภทผลิตภัณฑ์ สกส.', wDrugInc),
                    C('drugitems', 'sks_clain_control_type_id', '[ยา] ประเภทควบคุม สกส.', wDrugInc),
                    C('drugitems', 'sks_drug_code', '[ยา] รหัสยา สกส.', wDrugInc),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] ยาเสพติดให้โทษ ประเภท 1',
                        buildCtrlWhere(['Heroin', 'เฮโรอีน', 'Diacetylmorphine', 'Cocaine', 'โคเคน',
                            'MDMA', 'Ecstasy', 'LSD', 'Lysergic', 'Methamphetamine', 'เมทแอมเฟตามีน',
                            'Amphetamine', 'แอมเฟตามีน'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] ยาเสพติดให้โทษ ประเภท 2',
                        buildCtrlWhere(['Morphine', 'มอร์ฟีน', 'Fentanyl', 'เฟนทานิล',
                            'Pethidine', 'เพทิดีน', 'Meperidine', 'Methadone', 'เมทาโดน',
                            'Oxycodone', 'ออกซิโคโดน', 'Hydromorphone', 'ไฮโดรมอร์โฟน',
                            'Buprenorphine', 'บูพรีนอร์ฟีน', 'Tramadol', 'ทราเมดอล',
                            'Codeine', 'โคดีอีน'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] ยาเสพติดให้โทษ ประเภท 3',
                        buildCtrlWhere(['Dihydrocodeine', 'ไดไฮโดรโคดีอีน',
                            'Ethylmorphine', 'เอทิลมอร์ฟีน'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] ยาเสพติดให้โทษ ประเภท 4',
                        buildCtrlWhere(['Cannabis', 'กัญชา', 'Marijuana', 'THC', 'Tetrahydrocannabinol'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] ยาเสพติดให้โทษ ประเภท 5',
                        buildCtrlWhere(['กระท่อม', 'Kratom', 'Mitragyna', 'Mitragynine'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] วัตถุออกฤทธิ์ต่อจิตประสาท ประเภท 1',
                        buildCtrlWhere(['Midazolam', 'มิดาโซแลม'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] วัตถุออกฤทธิ์ต่อจิตประสาท ประเภท 2',
                        buildCtrlWhere(['Diazepam', 'ไดอาซีแพม', 'ไดอะซีแพม',
                            'Alprazolam', 'แอลปราโซแลม', 'Clonazepam', 'โคลนาซีแพม',
                            'Lorazepam', 'โลราซีแพม', 'Zolpidem', 'โซลพิเดม',
                            'Triazolam', 'ไตรอาโซแลม', 'Nitrazepam', 'นิทราซีแพม',
                            'Flunitrazepam', 'ฟลูนิทราซีแพม'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] วัตถุออกฤทธิ์ต่อจิตประสาท ประเภท 3',
                        buildCtrlWhere(['Phenobarbital', 'ฟีโนบาร์บิทอล', 'Phenobarbitone',
                            'Barbiturate', 'บาร์บิทูเรต', 'Amobarbital', 'Butabarbital',
                            'Secobarbital', 'Pentobarbital', 'เพนโทบาร์บิทอล'], wDrugInc)),
                    C('drugitems', 'drug_control_type_id', '[ยาควบคุม] วัตถุออกฤทธิ์ต่อจิตประสาท ประเภท 4',
                        buildCtrlWhere(['Ketamine', 'คีตามีน', 'Meprobamate', 'มีโพรบาเมท',
                            'Chlordiazepoxide', 'คลอร์ไดอาซีพอกไซด์', 'Clorazepate', 'โคลราซีเพต',
                            'Oxazepam', 'ออกซาซีแพม', 'Temazepam', 'เทมาซีแพม',
                            'Flurazepam', 'ฟลูราซีแพม', 'Bromazepam', 'โบรมาซีแพม',
                            'Estazolam', 'เอสตาโซแลม'], wDrugInc)),
                ]));
            }

            sections.push(sec);
            billSecNum++;
        }

        // 27. รายการ LAB Test
        const wd27 = await W('lab_items', 'isuse', 'Y');
        sections.push({ id: 'lab', lbl: '27. รายการ LAB Test', icon: '🧪', rows: await Promise.all([
            C('lab_items', 'lab_items_name', 'ชื่อรายการ LAB', wd27),
            C('lab_items', 'lab_items_group', 'กลุ่ม LAB', wd27),
            C('lab_items', 'lab_items_unit', 'หน่วย', wd27),
            C('lab_items', 'lab_items_normal_value', 'ค่าปกติ', wd27),
            C('lab_items', 'lab_items_default_value', 'ค่ามาตรฐาน', wd27),
            C('lab_items', 'critical_range_min_male', 'ค่าวิกฤตสูง (ชาย min)', wd27),
            C('lab_items', 'critical_range_max_male', 'ค่าวิกฤตสูง (ชาย max)', wd27),
            C('lab_items', 'critical_range_min_female', 'ค่าวิกฤตสูง (หญิง min)', wd27),
            C('lab_items', 'critical_range_max_female', 'ค่าวิกฤตสูง (หญิง max)', wd27),
            C('lab_items', 'critical_range_min_male2', 'ค่าวิกฤตต่ำ (ชาย min)', wd27),
            C('lab_items', 'critical_range_max_male2', 'ค่าวิกฤตต่ำ (ชาย max)', wd27),
            C('lab_items', 'critical_range_min_female2', 'ค่าวิกฤตต่ำ (หญิง min)', wd27),
            C('lab_items', 'critical_range_max_female2', 'ค่าวิกฤตต่ำ (หญิง max)', wd27),
            C('lab_items', 'specimen_code', 'Specimen', wd27),
            C('lab_items', 'display_order', 'ลำดับการรายงานผล', wd27),
            C('lab_items', 'ecode', 'รหัสผูกกับ LIS', wd27),
            C('lab_items', 'result_type', 'ประเภทการรายงานผล LAB', wd27),
            C('lab_items', 'protect_result_by_user', 'สิทธิอ่านผล ตามเจ้าหน้าที่', wd27),
            C('lab_items', 'protect_result_by_group', 'สิทธิอ่านผล ตามกลุ่ม', wd27),
        ]) });

        // 28. รายการ X-RAY
        const wd28 = await W('xray_items', 'isuse', 'Y');
        sections.push({ id: 'xray', lbl: '28. รายการ X-RAY', icon: '🩻', rows: await Promise.all([
            C('xray_items', 'xray_items_name', 'ชื่อรายการ XRAY', wd28),
            C('xray_items', 'xray_items_group', 'กลุ่มรายการ XRAY', wd28),
            C('xray_items', 'service_price', 'ราคา OPD', wd28, '', ['0', '0.00']),
            C('xray_items', 'service_price_ipd', 'ราคา IPD', wd28, '', ['0', '0.00']),
        ]) });

        // 29. วาดฟอร์ม X-RAY
        sections.push({ id: 'xray_form', lbl: '29. วาดฟอร์ม X-RAY', icon: '📄', rows: await Promise.all([
            C('xray_form_head', 'name', 'แบบฟอร์ม'),
            C('xray_form_head', 'xray_group', 'ประเภท/อวัยวะ'),
        ]) });

        // 30. ข้อมูล Blood Bank
        const wd30 = await W('blb_blood_items', 'isuse', 'Y');
        sections.push({ id: 'blb', lbl: '30. ข้อมูล Blood Bank', icon: '🩸', rows: await Promise.all([
            C('blb_blood_items', 'blb_blood_items_name', 'ชื่อชนิดโลหิต', wd30),
            C('blb_blood_items', 'blb_blood_items_code', 'รหัสสภากาชาด', wd30),
            C('blb_blood_items', 'blb_blood_items_icode', 'เชื่อมค่าบริการขอโลหิต', wd30),
            C('blb_blood_items', 'blb_blood_recieve_icode', 'เชื่อมค่าบริการ Crossmatch', wd30),
            C('blb_blood_items', 'blb_blood_crossmatch_icode', 'คิดค่า Crossmatch เมื่อ', wd30),
            C('blb_blood_items', 'blb_blood_items_price', 'ราคา', wd30, '', ['0', '0.00']),
        ]) });

        // 31. หัตถการ OPD / 32. หัตถการ ER
        const wdp2 = await W('er_oper_code', 'isuse', 'Y');
        for (const [pid, plbl, picon] of [
            ['er_opd', '31. รายการหัตถการ OPD (er_oper_code)', '🏥'],
            ['er_er', '32. รายการหัตถการ ER  (er_oper_code)', '🚑'],
        ]) {
            sections.push({ id: pid, lbl: plbl, icon: picon, rows: await Promise.all([
                C('er_oper_code', 'name', 'ชื่อรายการหัตถการ', wdp2),
                C('er_oper_code', 'icd9cm', 'ICD9', wdp2),
                C('er_oper_code', 'icd10tm', 'ICD10TM', wdp2),
                C('er_oper_code', 'price', 'ค่าบริการ', wdp2, '', ['0', '0.00']),
                C('er_oper_code', 'duration_minute', 'ระยะเวลา', wdp2),
                C('er_oper_code', 'search_keyword', 'คำช่วยค้นหา', wdp2),
            ]) });
        }

        // 33. รายการหัตถการ IPD / LR
        const wdp3 = await W('ipt_oper_code', 'isuse', 'Y');
        const iptRows = await Promise.all([
            C('ipt_oper_code', 'name', 'ชื่อรายการหัตถการ', wdp3),
            C('ipt_oper_code', 'icd9cm', 'ICD9', wdp3),
            C('ipt_oper_code', 'price', 'ค่าบริการ', wdp3, '', ['0', '0.00']),
            C('ipt_oper_code', 'use_opi_price', 'คิดราคาตามฝัง', wdp3),
            C('ipt_oper_code', 'is_investigation', 'Investigation', wdp3),
            C('ipt_oper_code', 'duration_minute', 'ระยะเวลา', wdp3),
            C('ipt_oper_code', 'search_keyword', 'คำช่วยค้นหา', wdp3),
        ]);
        [4, 5, 6].forEach(i => info(iptRows[i]));   // 3 รายการท้ายเป็นข้อมูลประกอบ ไม่นับเป็นข้อผิดพลาด
        sections.push({ id: 'ipt_ipd', lbl: '33. รายการหัตถการ IPD / LR', icon: '🛏️', rows: iptRows });

        // 35. รายการหัตถการ OR
        const wd35 = await W('operation_item', 'isuse', 'Y');
        sections.push({ id: 'proc_or', lbl: '35. รายการหัตถการ OR', icon: '🔪', rows: await Promise.all([
            C('operation_item', 'operation_group_id', 'กลุ่มการผ่าตัด', wd35),
            C('operation_item', 'name', 'ชื่อรายการผ่าตัด', wd35),
            C('operation_item', 'icode', 'ชื่อค่าใช้จ่าย', wd35),
            C('operation_item', 'icd9', 'ICD9', wd35),
            C('operation_item', 'keyword', 'คำค้นหา', wd35),
            C('operation_item', 'price', 'ราคา OPD', wd35, '', ['0', '0.00']),
            C('operation_item', 'price_ipd', 'ราคา IPD', wd35, '', ['0', '0.00']),
        ]) });

        // 36. รายการหัตถการวิสัญญี
        const wd36 = await W('operation_anes_oper', 'isuse', 'Y');
        sections.push({ id: 'proc_anes', lbl: '36. รายการหัตถการวิสัญญี', icon: '😴', rows: await Promise.all([
            C('operation_anes_oper', 'operation_anes_oper_name', 'ชื่อหัตถการ', wd36),
            C('operation_anes_oper', 'icode', 'ชื่อค่าใช้จ่าย', wd36),
            C('operation_anes_oper', 'icd9', 'ICD9', wd36),
        ]) });

        // 37. รายการหัตถการทันตกรรม
        const wd37 = await W('dttm', 'active_status', 'Y');
        sections.push({ id: 'proc_dt', lbl: '37. รายการหัตถการทันตกรรม', icon: '🦷', rows: await Promise.all([
            C('dttm', 'name', 'ชื่อรายการหัตถการ', wd37),
            C('dttm', 'unit', 'หน่วย', wd37),
            C('dttm', 'dttm_group_id', 'หมวด', wd37),
            C('dttm', 'icd10', 'ICD10', wd37),
            C('dttm', 'icd9cm', 'ICD9', wd37),
            C('dttm', 'icode', 'รหัสค่าใช้จ่าย', wd37),
            C('dttm', 'opd_price1', 'ราคา OPD', wd37, '', ['0', '0.00']),
            C('dttm', 'ipd_price1', 'ราคา IPD', wd37, '', ['0', '0.00']),
            C('dttm', 'treatment', 'ประเภทบริการ', wd37),
            C('dttm', 'dt_treatment_type_id', 'ประเภทการรักษา', wd37),
            C('dttm', 'dttm_dw_report_group_id', 'ประเภทหมวดรายงานทันตกรรม', wd37),
            C('dttm', 'icd10tm_operation_code', 'ICD10TM', wd37),
            C('dttm', 'search_keyword', 'คำช่วยค้นหา', wd37),
            C('dttm', 'active_status', 'เปิดใช้งาน', wd37),
        ]) });

        // 38. รายการหัตถการกายภาพ / รายการกายอุปกรณ์
        const wd38 = await W('physic_items', 'active_status', 'Y');
        sections.push({ id: 'proc_pt', lbl: '38. รายการหัตถการกายภาพ/รายการกายอุปกรณ์', icon: '🤸', rows: await Promise.all([
            C('physic_items', 'name', 'ชื่อรายการ', wd38),
            C('physic_items', 'active_status', 'เปิดใช้งาน', wd38),
            C('physic_items', 'icode', 'ชื่อค่าบริการ', wd38),
            C('physic_items', 'physic_group_id', 'กลุ่มงาน', wd38),
            C('physic_items', 'physic_group_treatment_id', 'กลุ่มการรักษา', wd38),
            C('physic_items', 'physic_items_minute', 'ระยะเวลาทำหัตถการ', wd38),
            C('physic_items', 'price', 'ราคา', wd38, '', ['0', '0.00']),
            C('physic_items', 'icd9', 'ICD9', wd38),
            C('physic_items', 'f43_rehab_code', 'Rehab Code', wd38),
        ]) });

        // 41. รายการหัตถการแพทย์แผนไทย
        const dw41 = await W('health_med_operation_item', 'active_status', 'Y');
        sections.push({ id: 'proc_tm', lbl: '41. รายการหัตถการแพทย์แผนไทย', icon: '🌿', rows: await Promise.all([
            C('health_med_operation_item', 'health_med_operation_item_name', 'ชื่อรายการ', dw41),
            C('health_med_operation_item', 'icode', 'รหัสค่าใช้จ่าย', dw41),
            C('health_med_operation_item', 'icd10tm', 'ICD10TM', dw41),
            C('health_med_operation_item', 'health_med_operation_type_id', 'ประเภทหัตถการ', dw41),
            C('health_med_operation_item', 'price', 'ราคา', dw41, '', ['0', '0.00']),
            C('health_med_operation_item', 'active_status', 'สถานะ', dw41),
            C('health_med_operation_item', 'search_keyword', 'คำช่วยค้นหา', dw41),
        ]) });

        // 42. ตรวจสุขภาพ (Check up)
        sections.push({ id: 'checkup', lbl: '42. ตรวจสุขภาพ (Check up)', icon: '✅', rows: await Promise.all([
            C('checkup_group', 'checkup_group_name', 'รายการ Package ตรวจสุขภาพ'),
            C('checkup_group', 'company_id', 'รายชื่อองค์กร'),
        ]) });

        // 43. ข้อมูล Vaccine
        sections.push({ id: 'vaccine', lbl: '43. ข้อมูล Vaccine', icon: '💉', rows: await Promise.all([
            C('vaccine_item', 'vaccine_name', 'รายการ Vaccine'),
            C('vaccine_lot', 'lot_no', 'Lot Vaccine'),
        ]) });

        // 44. ข้อมูลรายการอาหาร (โภชนาการ)
        sections.push({ id: 'food', lbl: '44. ข้อมูลรายการอาหาร (โภชนาการ)', icon: '🥗', rows: await Promise.all([
            C('nutrition_food_type', 'nutrition_food_type_name', 'ชื่อกลุ่มอาหาร'),
            C('nutrition_food_sub_type', 'nutrition_food_sub_type_name', 'ชื่อประเภทอาหาร'),
            C('nutrition_food_sub_type', 'nutrition_food_type_id', 'กลุ่มอาหาร (ประเภท)'),
            C('nutrition_food', 'nutrition_food_name', 'ชื่อเมนูอาหาร'),
            C('nutrition_food', 'nutrition_food_sub_type_id', 'ประเภทอาหาร (เมนู)'),
            C('nutrition_food', 'active', 'เปิดใช้งาน'),
            C('nutrition_food_supply', 'nutrition_food_supply_name', 'ชื่ออาหารเสริม'),
            C('nutrition_food_sub_day', 'nutrition_food_sub_day_name', 'ชื่อประเภทมื้ออาหาร'),
            C('nutrition_food_day', 'nutrition_food_day_name', 'ชื่อมื้ออาหาร'),
            C('nutrition_food_day', 'nutrition_food_sub_day_id', 'ประเภทมื้ออาหาร (มื้อ)'),
            C('nutrition_food_disease', 'nutrition_food_disease_name', 'อาหารเฉพาะโรค'),
            C('nutrition_food_special', 'nutrition_food_special_name', 'อาหารเฉพาะกลุ่ม'),
        ]) });

        // 45. ข้อมูลรายการ Consult โภชนาการ
        const wdNcs = await W('nutri_consult_screen_title', 'nutri_cs_screen_title_active', 'Y');
        const wdNcr = await W('nutri_consult_report_title', 'nutri_cs_report_title_active', 'Y');
        sections.push({ id: 'nutri_consult', lbl: '45. ข้อมูลรายการ Consult โภชนาการ', icon: '🧑‍⚕️', rows: await Promise.all([
            C('nutri_consult_screen_title', 'nutri_cs_screen_title_name', 'ตัวเลือก ชักประวัติ (nutri_consult_screen_title)', wdNcs),
            C('nutri_consult_report_title', 'nutri_cs_report_title_name', 'ตัวเลือก ให้คำแนะนำ (nutri_consult_report_title)', wdNcr),
            C('nutri_consult_sub_type', 'nutri_consult_sub_type_name', 'ตัวเลือกกิจกรรม Consult — ชื่อ (nutri_consult_sub_type)'),
            C('nutri_consult_sub_type', 'nutri_consult_type_id', 'ตัวเลือกกิจกรรม Consult — ประเภท (nutri_consult_type_id)'),
        ]) });

        // 46. คำค้น CC/HPI/PE
        sections.push({ id: 'keyword', lbl: '46. คำค้น CC/HPI/PE', icon: '🔍', rows: await Promise.all([
            C('cc_text', 'cc_name', 'CC (Chief Complaint)'),
            C('hpi_text', 'hpi_name', 'HPI (History of Present Illness)'),
            C('pe_text', 'pe_name', 'PE (Physical Examination)'),
        ]) });

        res.json({ success: true, sections });
    } catch (error) {
        console.error('basic-checker/run error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        try { if (conn) await conn.end(); } catch (e) { /* ปิดไม่ได้ก็ไม่เป็นไร */ }
    }
});

// POST /api/basic-checker/detail
app.post('/api/basic-checker/detail', async (req, res) => {
    const { host, port, database, user, password, type, table, column, where } = req.body;

    const tbl = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
    const col = String(column || '').replace(/[^a-zA-Z0-9_]/g, '');
    const wh = String(where || '1=1');

    if (!tbl || !col || wh.length > 5000) return res.json({ success: false, error: 'invalid params' });
    if (!BC_ALLOWED_TABLES.has(tbl)) return res.json({ success: false, error: 'table not allowed' });

    let conn = null;
    try {
        if (type === 'postgresql') {
            conn = new PgClient({ host, port: parseInt(port), user, password, database, connectionTimeoutMillis: 15000 });
            await conn.connect();
            await conn.query('SET statement_timeout = 120000').catch(() => {});
        } else {
            conn = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
        }

        const T = bcTools(conn, type);
        const QI = T.QI;
        const qcol = QI(col), qtbl = QI(tbl);

        // _raw_ แปลว่า WHERE ที่ส่งมารวมเงื่อนไข "ข้อมูลขาด" ไว้แล้ว
        let empty;
        if (col === '_raw_') {
            empty = '1=1';
        } else {
            const castCol = T.isPg ? qcol + '::text' : qcol;
            empty = qcol + " IS NULL OR " + castCol + " = ''";
        }

        const tblCols = await T.getCols(tbl);
        const cols = tblCols === false ? [] : tblCols;

        let sortActiveCol = null;
        for (const c of BC_STATUS_CANDIDATES) { if (cols.indexOf(c) >= 0) { sortActiveCol = c; break; } }

        let sortCodeCol = null;
        for (const c of (BC_CODE_PRIORITY[tbl] || ['code', 'id'])) { if (cols.indexOf(c) >= 0) { sortCodeCol = c; break; } }
        if (!sortCodeCol) {
            for (const c of cols) { if (c === 'code' || /_code$/.test(c)) { sortCodeCol = c; break; } }
        }

        const orderParts = [];
        if (sortActiveCol) orderParts.push('CASE WHEN ' + QI(sortActiveCol) + " = 'Y' THEN 0 ELSE 1 END");
        if (sortCodeCol) orderParts.push(QI(sortCodeCol) + ' ASC');
        const orderBy = orderParts.length ? ' ORDER BY ' + orderParts.join(', ') : '';

        const sql = 'SELECT * FROM ' + qtbl + ' WHERE (' + empty + ') AND (' + wh + ')' + orderBy + ' LIMIT 150';
        const rows = (await T.run(sql)).rows;

        res.json({ success: true, rows, count: rows.length });
    } catch (error) {
        console.error('basic-checker/detail error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        try { if (conn) await conn.end(); } catch (e) { /* ปิดไม่ได้ก็ไม่เป็นไร */ }
    }
});

// CIPN pttype list
app.post('/api/get-cipn-pttype-list', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const sql = `SELECT pttype, name FROM pttype WHERE hipdata_code='OFC' AND isuse='Y' ORDER BY name`;
        let rows;
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            const result = await client.query(sql);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            const [r] = await connection.execute(sql);
            await connection.end();
            rows = r;
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// CIPN กลุ่ม 46 กรณีใช้เลขอนุมัติ
app.post('/api/get-cipn-group46', async (req, res) => {
    try {
        const { host, port, database, user, password, type, dateFrom, dateTo, selectedPttypes } = req.body;
        const isPg = type === 'postgresql';
        const [ph1, ph2] = isPg ? ['$1', '$2'] : ['?', '?'];

        const pttypeFilter = (selectedPttypes && selectedPttypes.length > 0)
            ? `AND ip.pttype IN (${selectedPttypes.map(p => `'${p.replace(/'/g,"''")}'`).join(',')})`
            : `AND ip.pttype IN (SELECT pttype FROM pttype WHERE hipdata_code='OFC')`;

        const buildQuery = () => `
            SELECT p.hn, i.an, i.regdate AS date_admit, i.regtime AS time_admit,
                ip.auth_code,
                (CASE WHEN ip.auth_code IS NOT NULL AND ip.auth_code <> ''
                           AND ip.auth_code NOT LIKE 'PP%'
                      THEN 'Y' ELSE 'N' END) AS auth_code_check,
                CONCAT(p.pname, p.fname, '  ', p.lname) AS ptname,
                i.dchdate, i.dchtime
            FROM ipt i
            LEFT JOIN ipt_pttype ip ON ip.an = i.an
            LEFT JOIN patient p ON p.hn = i.hn
            WHERE i.dchdate BETWEEN ${ph1} AND ${ph2}
              ${pttypeFilter}
            ORDER BY i.dchdate, i.an
        `;

        let rows;
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const result = await client.query(buildQuery(), [dateFrom, dateTo]);
            await client.end();
            rows = result.rows;
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [r] = await connection.execute(buildQuery().replace(/\$1/g,'?').replace(/\$2/g,'?'), [dateFrom, dateTo]);
            await connection.end();
            rows = r;
        }
        const normalized = rows.map(r => { const o={}; Object.keys(r).forEach(k=>{ o[k]=r[k]; }); return o; });
        res.json({ success: true, data: normalized, count: normalized.length });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// บันทึก auth_code → ipt_pttype
app.post('/api/update-cipn-auth-code', async (req, res) => {
    try {
        const { host, port, database, user, password, type, an, auth_code } = req.body;
        const val = (auth_code || '').trim();
        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 10000 });
            await client.connect();
            await client.query(`UPDATE ipt_pttype SET auth_code = $1 WHERE an = $2`, [val, an]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 10000 });
            await connection.execute(`UPDATE ipt_pttype SET auth_code = ? WHERE an = ?`, [val, an]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ==================== C566: ตรวจสอบหัตถการใน er_oper_code ====================
app.post('/api/get-c566-er-oper', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        const sql = `SELECT icode, name, icd9cm, price FROM ${isPg ? '' : '`'}er_oper_code${isPg ? '' : '`'} WHERE icd9cm IN ('9925','9224') ORDER BY icd9cm, icode`;
        let rows = [];
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(sql);
            rows = r.rows;
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(sql);
            rows = r;
            await connection.end();
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('get-c566-er-oper error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== ดูข้อมูล / แก้ไข / เพิ่ม drugitems_cancer ====================
app.post('/api/get-drugitems-cancer', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        let rows = [];
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(`SELECT icode, name, strength, units FROM drugitems_cancer ORDER BY icode`);
            rows = r.rows;
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(`SELECT icode, name, strength, units FROM \`drugitems_cancer\` ORDER BY icode`);
            rows = r;
            await connection.end();
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('get-drugitems-cancer error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/upsert-drugitems-cancer-row', async (req, res) => {
    try {
        const { host, port, database, user, password, type, icode, name, strength, units } = req.body;
        if (!icode || !icode.trim()) return res.json({ success: false, error: 'icode ห้ามว่าง' });
        const isPg = type === 'postgresql';
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(
                `INSERT INTO drugitems_cancer (icode, name, strength, units) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (icode) DO UPDATE SET name=EXCLUDED.name, strength=EXCLUDED.strength, units=EXCLUDED.units`,
                [icode.trim(), name || null, strength || null, units || null]
            );
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(
                `INSERT INTO \`drugitems_cancer\` (icode, name, strength, units) VALUES (?,?,?,?)
                 ON DUPLICATE KEY UPDATE name=VALUES(name), strength=VALUES(strength), units=VALUES(units)`,
                [icode.trim(), name || null, strength || null, units || null]
            );
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('upsert-drugitems-cancer-row error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/delete-drugitems-cancer-row', async (req, res) => {
    try {
        const { host, port, database, user, password, type, icode } = req.body;
        if (!icode) return res.json({ success: false, error: 'icode ห้ามว่าง' });
        const isPg = type === 'postgresql';
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`DELETE FROM drugitems_cancer WHERE icode=$1`, [icode]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(`DELETE FROM \`drugitems_cancer\` WHERE icode=?`, [icode]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('delete-drugitems-cancer-row error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ==================== drug_morphine: เลือก icode จาก drugitems มาเพิ่ม + ดู/แก้ไข/ลบ ====================

// รายการยาที่ใช้งานอยู่ (istatus='Y') สำหรับเลือกเพิ่มเข้า drug_morphine — ไม่แสดง icode ที่มีอยู่แล้ว
app.post('/api/get-drugitems-for-morphine', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        let rows = [];
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(`SELECT icode, name, strength, units, CONCAT(name,' ',strength,' ',units) AS drugname FROM drugitems WHERE istatus='Y' AND icode NOT IN (SELECT icode FROM drug_morphine) ORDER BY name`);
            rows = r.rows;
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(`SELECT icode, name, strength, units, CONCAT(name,' ',strength,' ',units) AS drugname FROM \`drugitems\` WHERE istatus='Y' AND icode NOT IN (SELECT icode FROM drug_morphine) ORDER BY name`);
            rows = r;
            await connection.end();
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('get-drugitems-for-morphine error:', error);
        res.json({ success: false, error: error.message });
    }
});

// เพิ่มรายการที่เลือกเข้า drug_morphine — drug_morphine_id เริ่มที่ 1 แล้วรันต่อจากเลขมากสุด+1
app.post('/api/add-drug-morphine-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, items } = req.body;
        if (!items || !items.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });
        const isPg = type === 'postgresql';

        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            const maxR = await client.query(`SELECT COALESCE(MAX(drug_morphine_id),0) AS maxid FROM drug_morphine`);
            let nextId = parseInt(maxR.rows[0].maxid) + 1;
            for (const item of items) {
                await client.query(
                    `INSERT INTO drug_morphine (drug_morphine_id, icode, name, strength, units) VALUES ($1,$2,$3,$4,$5)`,
                    [nextId, item.icode, item.name || null, item.strength || null, item.units || null]
                );
                nextId++;
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            const [maxR] = await connection.execute(`SELECT COALESCE(MAX(drug_morphine_id),0) AS maxid FROM drug_morphine`);
            let nextId = parseInt(maxR[0].maxid) + 1;
            for (const item of items) {
                await connection.execute(
                    `INSERT INTO \`drug_morphine\` (drug_morphine_id, icode, name, strength, units) VALUES (?,?,?,?,?)`,
                    [nextId, item.icode, item.name || null, item.strength || null, item.units || null]
                );
                nextId++;
            }
            await connection.end();
        }
        res.json({ success: true, added: items.length });
    } catch (error) {
        console.error('add-drug-morphine-items error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ดึงรายการ drug_morphine ที่บันทึกไว้ทั้งหมด
app.post('/api/get-drug-morphine-list', async (req, res) => {
    try {
        const { host, port, database, user, password, type } = req.body;
        const isPg = type === 'postgresql';
        let rows = [];
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(`SELECT dm.drug_morphine_id, dm.icode, dm.name, dm.strength, dm.units, di.ttmt_code FROM drug_morphine dm LEFT JOIN drugitems di ON di.icode = dm.icode ORDER BY dm.drug_morphine_id`);
            rows = r.rows;
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [r] = await connection.execute(`SELECT dm.drug_morphine_id, dm.icode, dm.name, dm.strength, dm.units, di.ttmt_code FROM \`drug_morphine\` dm LEFT JOIN \`drugitems\` di ON di.icode = dm.icode ORDER BY dm.drug_morphine_id`);
            rows = r;
            await connection.end();
        }
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('get-drug-morphine-list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// แก้ไขแถว drug_morphine ตาม drug_morphine_id
app.post('/api/update-drug-morphine-row', async (req, res) => {
    try {
        const { host, port, database, user, password, type, drug_morphine_id, icode, name, strength, units } = req.body;
        if (!drug_morphine_id) return res.json({ success: false, error: 'ไม่พบ drug_morphine_id' });
        const isPg = type === 'postgresql';
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(
                `UPDATE drug_morphine SET icode=$1, name=$2, strength=$3, units=$4 WHERE drug_morphine_id=$5`,
                [icode, name || null, strength || null, units || null, drug_morphine_id]
            );
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(
                `UPDATE \`drug_morphine\` SET icode=?, name=?, strength=?, units=? WHERE drug_morphine_id=?`,
                [icode, name || null, strength || null, units || null, drug_morphine_id]
            );
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('update-drug-morphine-row error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ลบแถว drug_morphine ตาม drug_morphine_id
app.post('/api/delete-drug-morphine-row', async (req, res) => {
    try {
        const { host, port, database, user, password, type, drug_morphine_id } = req.body;
        if (!drug_morphine_id) return res.json({ success: false, error: 'ไม่พบ drug_morphine_id' });
        const isPg = type === 'postgresql';
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            await client.query(`DELETE FROM drug_morphine WHERE drug_morphine_id=$1`, [drug_morphine_id]);
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            await connection.execute(`DELETE FROM \`drug_morphine\` WHERE drug_morphine_id=?`, [drug_morphine_id]);
            await connection.end();
        }
        res.json({ success: true });
    } catch (error) {
        console.error('delete-drug-morphine-row error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/update-billtran-vercode', async (req, res) => {
    try {
        const { host, port, database, user, password, type, debt_id, vercode } = req.body;
        console.log(`[update-billtran-vercode] debt_id=${JSON.stringify(debt_id)} (${typeof debt_id}), vercode=${JSON.stringify(vercode)}, type=${type}`);
        if (debt_id === undefined || debt_id === null || debt_id === '') {
            return res.json({ success: false, error: 'debt_id ห้ามว่าง' });
        }
        const isPg = type === 'postgresql';
        if (isPg) {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 15000 });
            await client.connect();
            const r = await client.query(
                `UPDATE rcpt_debt SET sss_approval_code=$1 WHERE debt_id=$2`,
                [vercode || '', debt_id]
            );
            await client.end();
            console.log(`[update-billtran-vercode] PG rowCount=${r.rowCount}`);
            if (r.rowCount === 0) return res.json({ success: false, error: `ไม่พบ debt_id=${debt_id} ใน rcpt_debt` });
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 15000 });
            const [result] = await connection.execute(
                `UPDATE \`rcpt_debt\` SET sss_approval_code=? WHERE debt_id=?`,
                [vercode || '', debt_id]
            );
            await connection.end();
            console.log(`[update-billtran-vercode] MySQL affectedRows=${result.affectedRows}`);
            if (result.affectedRows === 0) return res.json({ success: false, error: `ไม่พบ debt_id=${debt_id} ใน rcpt_debt` });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('update-billtran-vercode error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุนบริการตรวจคัดกรองมะเร็งเต้านมด้วยแมมโมแกรม/อัลตราซาวด์
// ----------------------------------------------------------------------------
// ตรวจสอบตามลำดับ
//   ลำดับที่ 1  ต้องมีค่าใช้จ่าย ADP Code = 42333 (nondrugitems.nhso_adp_code)
//   ลำดับที่ 2  ต้องเป็นคนไทย patient.nationality = '99'
//   ลำดับที่ 3  ต้องเป็นคนไข้อายุ 40 ปีขึ้นไป (คิด ณ วันรับบริการ)
//   ลำดับที่ 4  ต้องเป็นสิทธิ UC / ข้าราชการ / ประกันสังคม
//               pttype.hipdata_code IN ('UCS','WEL','OFC','SSS')
//   ลำดับที่ 5  ต้องมีวินิจฉัย Z123 — ถ้าไม่มี Tools เติมลง ovstdiag ให้ได้
//   ลำดับที่ 6  ต้องไม่มี ADP Code = WALKIN / ER-EXT — ถ้ามี Tools ลบออกให้ได้
//
// ลำดับ 1-4 เป็นเงื่อนไขคัดกรอง ไม่เข้าเงื่อนไขจะไม่ถูกดึงมา
// ลำดับ 5-6 แก้ไขได้ จึงดึงมาแสดงแล้วติดธง 'ต้องเพิ่ม' / 'ต้องตัด' ไว้ให้เลือกจัดการ
// ============================================================================
const MAMMO_DX      = 'Z123';
const MAMMO_ADP     = '42333';
const MAMMO_BAD_ADP = ['WALKIN', 'ER-EXT'];

app.post('/api/get-feeschedule-mammogram', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, type } = cfg;
        const isPg = type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const badList = MAMMO_BAD_ADP.map(c => `'${c}'`).join(',');

        // อายุ ณ วันรับบริการ
        const ageExpr = isPg
            ? `DATE_PART('year', AGE(ov.vstdate, pt.birthday))::int`
            : `TIMESTAMPDIFF(YEAR, pt.birthday, ov.vstdate)`;

        const agg = (expr, inner) => isPg
            ? `(SELECT STRING_AGG(DISTINCT CAST(${expr} AS TEXT), ', ') ${inner})`
            : `(SELECT GROUP_CONCAT(DISTINCT CAST(${expr} AS CHAR) SEPARATOR ', ') ${inner})`;

        const yn = (inner) => `CASE WHEN EXISTS (${inner}) THEN 'Y' ELSE 'N' END`;

        // ลำดับที่ 5 — มี Z123 หรือยัง
        const hasDx  = `SELECT 1 FROM ovstdiag d WHERE d.vn = ov.vn AND d.icd10 = '${MAMMO_DX}'`;
        // ลำดับที่ 6 — มี ADP ที่ห้ามมีติดอยู่หรือไม่
        const hasBad = `SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                        WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${badList})`;

        // รายการวินิจฉัยทั้งหมดของ visit (ดูได้ว่า Z123 มาคู่กับอะไร)
        const dxAgg      = agg('d2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        // ชื่อรายการที่เป็น ADP 42333
        const adpItemAgg = agg('n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = '${MAMMO_ADP}'`);
        // ADP ที่ต้องตัด และ ADP code ทุกตัวใน visit
        const badAdpAgg  = agg('nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${badList})`);
        const adpAllAgg  = agg('n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                   AS "วันที่รับบริการ",
                ov.vsttime                                   AS "เวลารับบริการ",
                ov.hn                                        AS "HN",
                ov.vn                                        AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname)    AS "ชื่อ-นามสกุล",
                pt.cid                                       AS "เลขบัตรประชาชน",
                pt.sex                                       AS "เพศ",
                pt.birthday                                  AS "วันเกิด",
                ${ageExpr}                                   AS "อายุ (ปี)",
                pt.nationality                               AS "สัญชาติ",
                ov.pttype                                    AS "รหัสสิทธิ",
                ptt.name                                     AS "ชื่อสิทธิ",
                ptt.hipdata_code                             AS "hipdata_code",
                ${yn(hasDx)}                                 AS "f_dx",
                ${yn(hasBad)}                                AS "f_bad",
                ${dxAgg}                                     AS "ICD10 ในวิสิต",
                ${adpItemAgg}                                AS "รายการ ADP ${MAMMO_ADP}",
                ${badAdpAgg}                                 AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                                 AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 ต้องมีค่าใช้จ่าย ADP 42333
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = '${MAMMO_ADP}'
                )
                -- ลำดับที่ 2 คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 3 อายุ 40 ปีขึ้นไป
                AND ${ageExpr} >= 40
                -- ลำดับที่ 4 สิทธิ UC / ข้าราชการ / ประกันสังคม
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2
                    WHERE p2.hipdata_code IN ('UCS','WEL','OFC','SSS')
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            const noDx = !Y(r.f_dx);            // ลำดับที่ 5 ไม่ผ่าน
            const bad  = Y(r.f_bad);            // ลำดับที่ 6 ไม่ผ่าน

            const problems = [];
            if (noDx) problems.push('ต้องเพิ่มวินิจฉัย ' + MAMMO_DX);
            if (bad)  problems.push('ต้องตัด ADP ' + MAMMO_BAD_ADP.join('/'));

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': noDx ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'],
                'วันเกิด': r['วันเกิด'],
                'อายุ (ปี)': r['อายุ (ปี)'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code']
            };
            o['วินิจฉัย ' + MAMMO_DX] = noDx ? 'ไม่มี' : 'มี';
            o['_bad'] = [].concat(noDx ? ['วินิจฉัย ' + MAMMO_DX] : [], bad ? ['ADP ที่ต้องตัด'] : []);
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['รายการ ADP ' + MAMMO_ADP] = r['รายการ ADP ' + MAMMO_ADP];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            addCodes: { icd10: [MAMMO_DX] }, excludeCodes: MAMMO_BAD_ADP
        });
    } catch (error) {
        console.error('feeschedule-mammogram error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// แมมโมแกรม — Tools เติมวินิจฉัย Z123 ให้วิสิตที่เลือก (ลำดับที่ 5)
// เช็คซ้ำก่อนเขียนทุกครั้ง ถ้ามี Z123 อยู่แล้วจะข้าม ไม่เขียนซ้ำ
// ============================================================================
app.post('/api/add-feeschedule-mammogram-dx', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    const dup = await q(
                        `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, MAMMO_DX]);
                    if (dup.length) { detail.skip.push(MAMMO_DX + ' มีอยู่แล้ว'); skipped++; results.push(detail); continue; }

                    if (isPg) {
                        const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                        await q(
                            `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                             VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                            [sid, v.vn, MAMMO_DX, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                    } else {
                        await q(
                            `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                             VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                            [v.vn, MAMMO_DX, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                    }
                    detail.added.push(MAMMO_DX);
                    added++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added, skipped, failed, errors, results, codes: [MAMMO_DX] });
    } catch (error) {
        console.error('add-feeschedule-mammogram-dx error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});


// ============================================================================
// Fee Schedule — helper ร่วมของกองทุนย่อย
// ============================================================================

// ---- จัดรูปวันที่/เวลาให้คงที่ก่อนส่งออกหน้าเว็บ ----
// วันที่: ตัดส่วนเวลาทิ้ง เหลือ YYYY-MM-DD  (ถ้าเป็น Date object ใช้ค่าตามเวลาเครื่อง ไม่ใช่ UTC
//        ไม่งั้นจะเลื่อนไป 1 วันเหมือนปัญหาเดิมของ pg)
// เวลา  : เหลือ HH:MM:SS
function fsDateOnly(v) {
    if (v === null || v === undefined || v === '') return v;
    if (v instanceof Date) {
        const y = v.getFullYear();
        const m = String(v.getMonth() + 1).padStart(2, '0');
        const d = String(v.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    const str = String(v);
    const m = str.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : str;
}

function fsTimeOnly(v) {
    if (v === null || v === undefined || v === '') return v;
    if (v instanceof Date) {
        const hh = String(v.getHours()).padStart(2, '0');
        const mm = String(v.getMinutes()).padStart(2, '0');
        const ss = String(v.getSeconds()).padStart(2, '0');
        return `${hh}:${mm}:${ss}`;
    }
    const str = String(v);
    const m = str.match(/(\d{2}:\d{2}:\d{2})/) || str.match(/(\d{2}:\d{2})/);
    return m ? m[1] : str;
}

// เดินทุกแถวแล้วจัดรูปคอลัมน์ที่เป็นวันที่/เวลาตามชื่อคอลัมน์
function fsNormRows(rows) {
    return rows.map(r => {
        const o = {};
        Object.keys(r).forEach(k => {
            if (k.indexOf('วันที่') === 0 || k === 'วันเกิด') o[k] = fsDateOnly(r[k]);
            else if (k.indexOf('เวลา') === 0) o[k] = fsTimeOnly(r[k]);
            else o[k] = r[k];
        });
        return o;
    });
}

// ---- แปลงผลจาก "กรองทิ้ง" เป็น "ตรวจแล้วให้ Tools ลบ" ----
// rows ต้องมีคอลัมน์ f_bad ('Y'/'N') บอกว่ามี ADP ที่ห้ามอยู่ไหม
// คืนแถวใหม่ที่แทรก สถานะ / สิ่งที่ต้องแก้ / ต้องตัด ไว้ถัดจากคอลัมน์ VN
function fsMarkCut(rows, exList) {
    const label = exList.join(' หรือ ');
    return rows.map(r => {
        const bad = String(r.f_bad === undefined ? 'N' : r.f_bad).toUpperCase() === 'Y';
        const o = {};
        Object.keys(r).forEach(k => {
            if (k === 'f_bad') return;
            o[k] = r[k];
            if (k === 'VN') {
                o['สถานะ'] = bad ? 'ไม่สมบูรณ์' : 'สมบูรณ์';
                o['สิ่งที่ต้องแก้'] = bad ? ('ต้องตัด ADP ' + label) : '-';
                o['ต้องตัด'] = bad ? 'Y' : 'N';
            }
        });
        return o;
    });
}

// รัน query เดียวกันได้ทั้ง MySQL และ PostgreSQL
async function fsRun(cfg, sql, params) {
    const { host, port, database, user, password, type } = cfg;
    if (type === 'postgresql') {
        const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 });
        await client.connect();
        try { return (await client.query(sql, params || [])).rows; }
        finally { await client.end(); }
    }
    const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
    try { const [r] = await connection.execute(sql, params || []); return r; }
    finally { await connection.end(); }
}

// ---- คิวสำหรับ endpoint ที่เขียนข้อมูล ทำทีละคำขอ ----
// ทุก endpoint ที่เพิ่มข้อมูลใช้รูปแบบ "เช็คก่อนว่ามีหรือยัง แล้วค่อยเขียน"
// ถ้าสองคำขอเข้ามาพร้อมกันกับวิสิตเดียวกัน (กดปุ่มรัว หรือเปิดหลายเครื่อง)
// ทั้งคู่จะเช็คแล้วไม่เจอ แล้วเขียนทั้งคู่ -> ได้ข้อมูลซ้ำ
// ทดสอบแล้วเกิดขึ้นจริงเมื่อยิงพร้อมกัน จึงต้องบังคับให้ทำทีละคำขอ
// งานพวกนี้เป็นงาน batch ที่เจ้าหน้าที่กดเป็นครั้งคราว การต่อคิวไม่กระทบการใช้งาน
let fsWriteQueue = Promise.resolve();

function fsLockWrites() {
    let release;
    const gate = new Promise(res => { release = res; });
    const wait = fsWriteQueue;
    fsWriteQueue = wait.then(() => gate, () => gate);
    return wait.then(() => release, () => release);
}

// อายุ ณ วันรับบริการ
const fsAgeExpr = (isPg) => isPg
    ? `DATE_PART('year', AGE(ov.vstdate, pt.birthday))::int`
    : `TIMESTAMPDIFF(YEAR, pt.birthday, ov.vstdate)`;

const fsAgg = (isPg, expr, inner) => isPg
    ? `(SELECT STRING_AGG(DISTINCT CAST(${expr} AS TEXT), ', ') ${inner})`
    : `(SELECT GROUP_CONCAT(DISTINCT CAST(${expr} AS CHAR) SEPARATOR ', ') ${inner})`;

// ============================================================================
// Fee Schedule — กองทุนทันตกรรมในหญิงตั้งครรภ์
// ----------------------------------------------------------------------------
// ตรวจสอบตามลำดับ
//   ลำดับที่ 1  ต้องมีค่าใช้จ่าย ADP 30008 หรือ 30009 อย่างน้อยหนึ่งตัว จึงจะถูกดึงมา
//               แล้วเช็คต่อว่ามีครบทั้งคู่ไหม ขาดตัวไหน Tools เพิ่มลง opitemrece ให้ได้
//   ลำดับที่ 2  ต้องเป็นผู้หญิง patient.sex = '2'
//   ลำดับที่ 3  คนไทยเท่านั้น patient.nationality = '99'
//   ลำดับที่ 4  สิทธิ UC / ข้าราชการ (UCS, WEL, OFC)
//               ติ๊ก checkbox 'รวมสิทธิประกันสังคม' เพื่อเพิ่ม SSS เข้าไปด้วย
//   ลำดับที่ 5  ต้องมีวินิจฉัย Z0519 — ถ้าไม่มี Tools เติมลง ovstdiag ให้ได้
//   ลำดับที่ 6  ต้องมี ICD10TM ครบทั้ง 2330011 และ 2277310
//               อ่านจากหัตถการทันตกรรมที่ผูก ICD10TM ไว้ (opitemrece -> dttm)
//               ข้อนี้ติดธงบอกอย่างเดียว Tools ไม่เพิ่มให้ ต้องไปลงหัตถการในโปรแกรมหลัก
//   ลำดับที่ 7  ต้องไม่มี ADP WALKIN / ER-EXT — ถ้ามี Tools ลบออกให้ได้
//
// ลำดับ 1-4 เป็นเงื่อนไขคัดกรอง ไม่เข้าเงื่อนไขจะไม่ถูกดึงมา
// ลำดับ 1 (ส่วนที่ขาดไปตัวเดียว), 5, 6, 7 เป็นเงื่อนไขที่ติดธงไว้ให้ตรวจสอบ
// ============================================================================
const DENTAL_DX      = 'Z0519';
const DENTAL_ADP     = ['30008', '30009'];
const DENTAL_TM      = ['2330011', '2277310'];
const DENTAL_BAD_ADP = ['WALKIN', 'ER-EXT'];
const DENTAL_PTTYPE  = ['UCS', 'WEL', 'OFC'];
const DENTAL_PTTYPE_SSS = 'SSS';

// ชื่อคอลัมน์ ICD10TM ใน dttm เขียนไม่เหมือนกันในแต่ละรุ่น
// (icd10tm_operation_code / icd10tm0operation_code / ...) จึงอ่านชื่อจริงจาก schema
async function fsFindDttmIcd10tmColumn(cfg) {
    const isPg = cfg.type === 'postgresql';
    const sql = isPg
        ? `SELECT column_name FROM information_schema.columns
           WHERE table_name = 'dttm' AND column_name ILIKE '%icd10tm%'`
        : `SELECT column_name FROM information_schema.columns
           WHERE table_schema = ? AND table_name = 'dttm' AND column_name LIKE '%icd10tm%'`;
    const rows = await fsRun(cfg, sql, isPg ? [] : [cfg.database]);
    const cols = rows.map(r => String(r.column_name || r.COLUMN_NAME));

    const preferred = ['icd10tm_operation_code', 'icd10tm_operation_cod', 'icd10tm0operation_code'];
    const lower = cols.map(c => c.toLowerCase());
    for (const want of preferred) {
        const i = lower.indexOf(want);
        if (i !== -1) return { col: cols[i], all: cols };
    }
    // ไม่ตรงตัวไหนเลย -> เอาคอลัมน์แรกที่มีคำว่า operation ถ้ามี ไม่งั้นเอาตัวแรก
    const op = cols.find(c => /operation/i.test(c));
    return { col: op || cols[0] || null, all: cols };
}

// สิทธิที่ใช้ในลำดับที่ 4 — ติ๊ก includeSss แล้วจึงนับประกันสังคมด้วย
function fsDentalPttypes(includeSss) {
    return includeSss ? DENTAL_PTTYPE.concat(DENTAL_PTTYPE_SSS) : DENTAL_PTTYPE.slice();
}

app.post('/api/get-feeschedule-dental-anc', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, includeSss } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const quoted = (list) => list.map(c => `'${c}'`).join(',');

        // ICD10TM อ่านจาก dttm.icd10tm0operation_code
        // เชื่อมกับ visit ผ่านรายการค่าใช้จ่าย: ovst.vn -> opitemrece.icode -> dttm.icode
        const tmInfo = await fsFindDttmIcd10tmColumn(cfg);
        if (!tmInfo.col) {
            return res.json({
                success: false,
                error: 'ไม่พบคอลัมน์ ICD10TM ในตาราง dttm — คอลัมน์ที่มีคือ: '
                     + (tmInfo.all.length ? tmInfo.all.join(', ') : '(ไม่มีคอลัมน์ที่มีคำว่า icd10tm เลย)')
            });
        }
        const TM_COL = tmInfo.col;
        const TM_SRC = 'dttm.' + TM_COL;

        const hasTm = (code) =>
            `EXISTS (
                    SELECT 1 FROM opitemrece ot
                    JOIN dttm dt ON dt.icode = ot.icode
                    WHERE ot.vn = ov.vn AND dt.${TM_COL} = '${code}'
                )`;
        const hasAdp = (code) =>
            `EXISTS (SELECT 1 FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode WHERE o.vn = ov.vn AND n.nhso_adp_code = '${code}')`;
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        const hasDx  = `EXISTS (SELECT 1 FROM ovstdiag d WHERE d.vn = ov.vn AND d.icd10 = '${DENTAL_DX}')`;
        const hasBad = `EXISTS (
                    SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                    WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${quoted(DENTAL_BAD_ADP)})
                )`;

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const tmAgg = fsAgg(isPg, `dt2.${TM_COL}`,
            `FROM opitemrece ot2 JOIN dttm dt2 ON dt2.icode = ot2.icode
             WHERE ot2.vn = ov.vn AND dt2.${TM_COL} IS NOT NULL AND dt2.${TM_COL} <> ''`);
        const badAdpAgg = fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${quoted(DENTAL_BAD_ADP)})`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);
        const adpItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code IN (${quoted(DENTAL_ADP)})`);

        // ผู้ให้บริการ — เอารหัสจากคนที่ลงรายการ ADP ของกองทุนนี้ก่อน (opitemrece.doctor)
        // ไม่มีจึงใช้แพทย์เจ้าของวิสิต (ovst.doctor) แล้วเทียบ doctor.code เพื่อแสดงชื่อแทนรหัส
        const providerCodeExpr = `COALESCE(
                    (SELECT op9.doctor
                       FROM opitemrece op9
                       JOIN nondrugitems n9 ON n9.icode = op9.icode
                      WHERE op9.vn = ov.vn
                        AND n9.nhso_adp_code IN (${quoted(DENTAL_ADP)})
                        AND op9.doctor IS NOT NULL AND op9.doctor <> ''
                      ORDER BY op9.doctor LIMIT 1),
                    ov.doctor)`;
        const hasDoctorName = await fsHasColumn(cfg, 'doctor', 'name');
        const providerNameExpr = hasDoctorName
            ? `(SELECT dc.name FROM doctor dc WHERE dc.code = ${providerCodeExpr})`
            : `NULL`;

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.sex                                    AS "เพศ",
                pt.birthday                               AS "วันเกิด",
                ${fsAgeExpr(isPg)}                        AS "อายุ (ปี)",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${providerCodeExpr}                       AS "f_provider_code",
                ${providerNameExpr}                       AS "f_provider_name",
                ${yn(hasAdp(DENTAL_ADP[0]))}              AS "f_adp0",
                ${yn(hasAdp(DENTAL_ADP[1]))}              AS "f_adp1",
                ${yn(hasDx)}                              AS "f_dx",
                ${yn(hasTm(DENTAL_TM[0]))}                AS "f_tm0",
                ${yn(hasTm(DENTAL_TM[1]))}                AS "f_tm1",
                ${yn(hasBad)}                             AS "f_bad",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${tmAgg}                                  AS "ICD10TM ในวิสิต",
                ${adpItemAgg}                             AS "รายการ ADP ${DENTAL_ADP.join('/')}",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 ต้องมี ADP 30008 หรือ 30009 อย่างน้อยหนึ่งตัว
                AND EXISTS (
                    SELECT 1 FROM opitemrece o1
                    JOIN nondrugitems n1 ON n1.icode = o1.icode
                    WHERE o1.vn = ov.vn AND n1.nhso_adp_code IN (${quoted(DENTAL_ADP)})
                )
                -- ลำดับที่ 2 ผู้หญิงเท่านั้น
                AND pt.sex = '2'
                -- ลำดับที่ 3 คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 4 สิทธิ UC / ข้าราชการ (+ ประกันสังคมเมื่อติ๊ก checkbox)
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2
                    WHERE p2.hipdata_code IN (${quoted(fsDentalPttypes(includeSss))})
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            // ลำดับที่ 1 — ADP ที่ยังขาด (เพิ่มได้)
            const missAdp = DENTAL_ADP.filter((c, i) => !Y(r['f_adp' + i]));
            // ลำดับที่ 5 — วินิจฉัยที่ยังขาด (เพิ่มได้)
            const noDx = !Y(r.f_dx);
            // ลำดับที่ 6 — ICD10TM ที่ยังขาด (เพิ่มให้ไม่ได้ แจ้งอย่างเดียว)
            const missTm = DENTAL_TM.filter((c, i) => !Y(r['f_tm' + i]));
            // ลำดับที่ 7 — ADP ที่ต้องตัด
            const bad = Y(r.f_bad);

            const problems = [];
            if (missAdp.length) problems.push('ต้องเพิ่ม ADP ' + missAdp.join('/'));
            if (noDx)           problems.push('ต้องเพิ่มวินิจฉัย ' + DENTAL_DX);
            if (missTm.length)  problems.push('ขาด ICD10TM ' + missTm.join('/') + ' (ลงหัตถการเอง)');
            if (bad)            problems.push('ต้องตัด ADP ' + DENTAL_BAD_ADP.join('/'));

            // 'ต้องเพิ่ม' ติดเฉพาะสิ่งที่ Tools เขียนให้ได้จริง (ADP + วินิจฉัย)
            // ICD10TM ที่ขาดทำให้ 'ไม่สมบูรณ์' แต่ไม่ทำให้ติ๊กเพิ่มได้
            const canAdd = missAdp.length > 0 || noDx;

            // ผู้ให้บริการ — แสดงชื่อที่เทียบได้จาก doctor.code เทียบไม่เจอค่อยแสดงรหัสตามเดิม
            const provCode = String(r['f_provider_code'] == null ? '' : r['f_provider_code']).trim();
            const provName = String(r['f_provider_name'] == null ? '' : r['f_provider_name']).trim();

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': canAdd ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N',
                'ผู้ให้บริการ': provName || provCode || '-',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'],
                'วันเกิด': r['วันเกิด'],
                'อายุ (ปี)': r['อายุ (ปี)'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code']
            };
            DENTAL_ADP.forEach((c, i) => { o['ADP ' + c] = Y(r['f_adp' + i]) ? 'มี' : 'ไม่มี'; });
            o['_bad'] = [].concat(
                missAdp.map(c => 'ADP ' + c),
                noDx ? ['วินิจฉัย ' + DENTAL_DX] : [],
                missTm.map(c => 'ICD10TM ' + c),
                bad ? ['ADP ที่ต้องตัด'] : []);
            o['วินิจฉัย ' + DENTAL_DX] = noDx ? 'ไม่มี' : 'มี';
            DENTAL_TM.forEach((c, i) => { o['ICD10TM ' + c] = Y(r['f_tm' + i]) ? 'มี' : 'ไม่มี'; });
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['ICD10TM ในวิสิต'] = r['ICD10TM ในวิสิต'];
            o['รายการ ADP ' + DENTAL_ADP.join('/')] = r['รายการ ADP ' + DENTAL_ADP.join('/')];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            icd10tmSource: TM_SRC,
            pttypeUsed: fsDentalPttypes(includeSss).join('/')
        });
    } catch (error) {
        console.error('feeschedule-dental-anc error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// ทันตกรรมหญิงตั้งครรภ์ — Tools เติมสิ่งที่ขาดให้วิสิตที่เลือก
//   - ลำดับที่ 5  วินิจฉัย Z0519 -> ovstdiag
//   - ลำดับที่ 1  ADP 30008 / 30009 ที่ยังขาด -> opitemrece
// ICD10TM (ลำดับที่ 6) ไม่เติมให้ เพราะต้องลงหัตถการทันตกรรมในโปรแกรมหลัก
// เช็คซ้ำก่อนเขียนทุกรายการ ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-dental-anc-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns } = cfg;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        // คอลัมน์ที่มีจริงใน opitemrece (แต่ละรุ่นไม่เท่ากัน) จะได้ใส่เฉพาะที่มี
        const colSql = isPg
            ? `SELECT column_name FROM information_schema.columns WHERE table_name = 'opitemrece'`
            : `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'opitemrece'`;
        const colRows = await fsRun(cfg, colSql, isPg ? [] : [database]);
        const oprCols = new Set(colRows.map(r => String(r.column_name || r.COLUMN_NAME).toLowerCase()));

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let addedDiag = 0, addedItem = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, diag: [], item: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor, pttype FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    // ---- ลำดับที่ 5: วินิจฉัย Z0519 -> ovstdiag ----
                    const dup = await q(
                        `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, DENTAL_DX]);
                    if (dup.length) {
                        detail.skip.push(`วินิจฉัย ${DENTAL_DX} มีอยู่แล้ว`);
                        skipped++;
                    } else {
                        if (isPg) {
                            const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                [sid, v.vn, DENTAL_DX, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        } else {
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                [v.vn, DENTAL_DX, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        }
                        detail.diag.push(DENTAL_DX);
                        addedDiag++;
                    }

                    // ---- ลำดับที่ 1: ADP ที่ยังขาด -> opitemrece ----
                    for (const code of DENTAL_ADP) {
                        const dupI = await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                             WHERE o.vn = ${P(1)} AND n.nhso_adp_code = ${P(2)}`, [vn, code]);
                        if (dupI.length) { detail.skip.push(`ADP ${code} มีอยู่แล้ว`); skipped++; continue; }

                        const items = await q(
                            `SELECT icode, name, price, income FROM nondrugitems
                             WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y' ORDER BY icode`, [code]);
                        if (!items.length) {
                            detail.skip.push(`ไม่พบรายการ ADP ${code} ที่เปิดใช้งาน (istatus='Y')`);
                            skipped++;
                            continue;
                        }
                        const it = items[0];
                        const price = Number(it.price || 0);

                        const want = {
                            hos_guid: newHosGuid(),
                            vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                            icode: it.icode, qty: 1, unitprice: price, sum_price: price,
                            paidst: '02', income: it.income, doctor: v.doctor, staff: v.doctor,
                            pttype: v.pttype
                        };
                        const cols = Object.keys(want).filter(c => oprCols.has(c));
                        const vals = cols.map(c => want[c]);
                        const marks = cols.map((_, i) => isPg ? `$${i + 1}` : '?').join(',');
                        await q(`INSERT INTO opitemrece (${cols.join(',')}) VALUES (${marks})`, vals);

                        detail.item.push(`ADP ${code} icode ${it.icode} ราคา ${price}`);
                        addedItem++;
                    }
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({
            success: true,
            addedDiag, addedItem, skipped, failed, errors, results,
            diagNoun: 'วินิจฉัย ' + DENTAL_DX,
            itemNoun: 'ADP ' + DENTAL_ADP.join('/')
        });
    } catch (error) {
        console.error('add-feeschedule-dental-anc-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// Fee Schedule — กองทุนบริการยาเม็ดเสริมธาตุเหล็ก
// ----------------------------------------------------------------------------
// ตรวจสอบตามลำดับ
//   ลำดับที่ 1  ต้องมีค่าใช้จ่าย ADP Code = 14001 (nondrugitems.nhso_adp_code)
//   ลำดับที่ 2  ต้องเป็นคนไทย patient.nationality = '99'
//   ลำดับที่ 3  ต้องเป็นคนไข้อายุ 13 - 45 ปี (คิด ณ วันรับบริการ)
//   ลำดับที่ 4  สิทธิ UC / ข้าราชการ / ประกันสังคม
//               pttype.hipdata_code IN ('UCS','WEL','OFC','SSS')
//   ลำดับที่ 5  ต้องมีวินิจฉัย D500 หรือ D508 หรือ D509 อย่างน้อยหนึ่งตัว
//               ถ้าไม่มีเลย Tools เติมให้ได้ — รหัสที่ลงเลือกจาก dropdown หน้าจอ
//   ลำดับที่ 6  ต้องมีวินิจฉัย Z130 — ถ้าไม่มี Tools เติมลง ovstdiag ให้ได้
//   ลำดับที่ 7  ต้องไม่มี ADP WALKIN / ER-EXT — ถ้ามี Tools ลบออกให้ได้
//
// ลำดับ 1-4 เป็นเงื่อนไขคัดกรอง ไม่เข้าเงื่อนไขจะไม่ถูกดึงมา
// ลำดับ 5-7 แก้ไขได้ จึงดึงมาแสดงแล้วติดธงไว้ให้เลือกจัดการ
// ============================================================================
const IRON_ADP      = '14001';
const IRON_ANEMIA   = ['D500', 'D508', 'D509'];   // ลำดับที่ 5 — มีตัวใดตัวหนึ่งก็ผ่าน
const IRON_SCREEN   = 'Z130';                     // ลำดับที่ 6
const IRON_BAD_ADP  = ['WALKIN', 'ER-EXT'];
const IRON_AGE_MIN  = 13;
const IRON_AGE_MAX  = 45;

app.post('/api/get-feeschedule-iron', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const age = fsAgeExpr(isPg);
        const quoted = (list) => list.map(c => `'${c}'`).join(',');
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        const hasAnemia = `EXISTS (SELECT 1 FROM ovstdiag d WHERE d.vn = ov.vn AND d.icd10 IN (${quoted(IRON_ANEMIA)}))`;
        const hasScreen = `EXISTS (SELECT 1 FROM ovstdiag dz WHERE dz.vn = ov.vn AND dz.icd10 = '${IRON_SCREEN}')`;
        const hasBad    = `EXISTS (
                    SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                    WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${quoted(IRON_BAD_ADP)})
                )`;

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const dxAnemiaAgg = fsAgg(isPg, 'd3.icd10', `FROM ovstdiag d3 WHERE d3.vn = ov.vn AND d3.icd10 IN (${quoted(IRON_ANEMIA)})`);
        const adpItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = '${IRON_ADP}'`);
        const badAdpAgg = fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${quoted(IRON_BAD_ADP)})`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.sex                                    AS "เพศ",
                pt.birthday                               AS "วันเกิด",
                ${age}                                    AS "อายุ (ปี)",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${yn(hasAnemia)}                          AS "f_anemia",
                ${yn(hasScreen)}                          AS "f_screen",
                ${yn(hasBad)}                             AS "f_bad",
                ${dxAnemiaAgg}                            AS "ICD10 D50x ที่พบ",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${adpItemAgg}                             AS "รายการ ADP ${IRON_ADP}",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 ต้องมีค่าใช้จ่าย ADP 14001
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = '${IRON_ADP}'
                )
                -- ลำดับที่ 2 คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 3 อายุ 13 - 45 ปี
                AND ${age} BETWEEN ${IRON_AGE_MIN} AND ${IRON_AGE_MAX}
                -- ลำดับที่ 4 สิทธิ UC / ข้าราชการ / ประกันสังคม
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2
                    WHERE p2.hipdata_code IN ('UCS','WEL','OFC','SSS')
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            const noAnemia = !Y(r.f_anemia);   // ลำดับที่ 5 ไม่ผ่าน
            const noScreen = !Y(r.f_screen);   // ลำดับที่ 6 ไม่ผ่าน
            const bad      = Y(r.f_bad);       // ลำดับที่ 7 ไม่ผ่าน

            const problems = [];
            if (noAnemia) problems.push('ต้องเพิ่มวินิจฉัย ' + IRON_ANEMIA.join('/'));
            if (noScreen) problems.push('ต้องเพิ่มวินิจฉัย ' + IRON_SCREEN);
            if (bad)      problems.push('ต้องตัด ADP ' + IRON_BAD_ADP.join('/'));

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': (noAnemia || noScreen) ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'],
                'วันเกิด': r['วันเกิด'],
                'อายุ (ปี)': r['อายุ (ปี)'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code']
            };
            o['วินิจฉัย ' + IRON_ANEMIA.join('/')] = noAnemia ? 'ไม่มี' : 'มี';
            o['_bad'] = [].concat(
                noAnemia ? ['วินิจฉัย ' + IRON_ANEMIA.join('/')] : [],
                noScreen ? ['วินิจฉัย ' + IRON_SCREEN] : [],
                bad ? ['ADP ที่ต้องตัด'] : []);
            o['วินิจฉัย ' + IRON_SCREEN] = noScreen ? 'ไม่มี' : 'มี';
            o['ICD10 D50x ที่พบ'] = r['ICD10 D50x ที่พบ'];
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['รายการ ADP ' + IRON_ADP] = r['รายการ ADP ' + IRON_ADP];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            addCodes: { icd10: IRON_ANEMIA.concat(IRON_SCREEN) }, excludeCodes: IRON_BAD_ADP
        });
    } catch (error) {
        console.error('feeschedule-iron error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// ยาเม็ดเสริมธาตุเหล็ก — Tools เติมวินิจฉัยที่ขาดให้วิสิตที่เลือก
//   - ลำดับที่ 5  ถ้าไม่มี D500/D508/D509 เลย ลงรหัสที่เลือกจาก dropdown (anemiaCode)
//   - ลำดับที่ 6  ถ้าไม่มี Z130 ลงให้
// รหัส anemiaCode ต้องอยู่ใน IRON_ANEMIA เท่านั้น ไม่รับค่าอื่นจากหน้าเว็บ
// เช็คซ้ำก่อนเขียนทุกรายการ ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-iron-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const { host, port, database, user, password, type, vns, anemiaCode } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const pick = IRON_ANEMIA.indexOf(anemiaCode) !== -1 ? anemiaCode : IRON_ANEMIA[IRON_ANEMIA.length - 1];

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';
        const inList = IRON_ANEMIA.map((_, i) => P(i + 2)).join(',');

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    const addDx = async (code) => {
                        if (isPg) {
                            const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        } else {
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                [v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        }
                        detail.added.push(code);
                        added++;
                    };

                    // ---- ลำดับที่ 5: มีตัวใดตัวหนึ่งอยู่แล้วก็ข้าม ไม่ลงซ้ำ ----
                    const anemia = await q(
                        `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 IN (${inList})`,
                        [vn].concat(IRON_ANEMIA));
                    if (anemia.length) { detail.skip.push('มีวินิจฉัย ' + IRON_ANEMIA.join('/') + ' อยู่แล้ว'); skipped++; }
                    else await addDx(pick);

                    // ---- ลำดับที่ 6: Z130 ----
                    const screen = await q(
                        `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, IRON_SCREEN]);
                    if (screen.length) { detail.skip.push(IRON_SCREEN + ' มีอยู่แล้ว'); skipped++; }
                    else await addDx(IRON_SCREEN);
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added, skipped, failed, errors, results, codes: [pick, IRON_SCREEN] });
    } catch (error) {
        console.error('add-feeschedule-iron-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});


// ============================================================================
// Fee Schedule — กองทุนวางแผนครอบครัวและป้องกันการตั้งครรภ์ไม่พึงประสงค์
// ----------------------------------------------------------------------------
// ยึด "ค่าใช้จ่าย ADP Code" เป็นหลัก แล้วไล่ตรวจตามลำดับ
//   ลำดับ 1 : ต้องมี ADP ของเมนูนั้น            -> ใช้เป็นตัวกรองแถว (ไม่เข้าเกณฑ์ = ไม่แสดง)
//   ลำดับ 2 : ต้องมีวินิจฉัย (และ ICD9 ในส่วนที่ 2) -> เป็นผลตรวจ ถ้าขาด Tools เพิ่มให้ได้
//   ลำดับ 3 : ต้องไม่มี ADP ที่ห้าม              -> เป็นผลตรวจ ถ้ามี Tools ลบให้ได้
//
// เงื่อนไขร่วมของกองทุน (สิทธิ / สัญชาติ / เพศ / อายุ 15-49) ยังใช้เป็นตัวกรองฐาน
// เพดานจำนวนครั้ง-QTY แสดงเป็นคอลัมน์ ไม่นับเป็น "ไม่สมบูรณ์" เพราะ Tools แก้ให้ไม่ได้
//   "/ปี"   = ปีปฏิทินเดียวกับวันรับบริการ
//   "/3 ปี" = ย้อนหลัง 36 เดือนนับจากวันรับบริการ
// ============================================================================
const FP_SUBS = {
    // 'all' = หัวข้อกองทุน แสดงทุกคนที่เข้าเงื่อนไขร่วม ไม่กรองด้วย ADP และไม่ตรวจอะไรต่อ
    'all':               { name: 'ทั้งหมด (เงื่อนไขร่วม)',        adp: null,      icd10: null,     icd9: null,   limit: null,                                exclude: [] },
    'fp-combined':       { name: 'ยาเม็ดคุมกำเนิดชนิดฮอร์โมนรวม', adp: 'FP003_1', icd10: ['Z304'], icd9: null,   limit: { kind: 'qty',   max: 13, years: 1 }, exclude: ['WALKIN','ER-EXT'] },
    'fp-single':         { name: 'ยาเม็ดคุมกำเนิดชนิดฮอร์โมนเดี่ยว', adp: 'FP003_2', icd10: ['Z304'], icd9: null,   limit: null,                                exclude: ['WALKIN','ER-EXT'] },
    'fp-emergency':      { name: 'ยาเม็ดคุมกำเนิดฉุกเฉิน',        adp: 'FP003_3', icd10: ['Z304'], icd9: null,   limit: { kind: 'visit', max: 2,  years: 1 }, exclude: ['WALKIN','ER-EXT'] },
    'fp-injection':      { name: 'ยาฉีดคุมกำเนิด',                adp: 'FP003_4', icd10: ['Z304'], icd9: null,   limit: { kind: 'visit', max: 5,  years: 1 }, exclude: ['WALKIN','ER-EXT'] },
    'fp-iud':            { name: 'ใส่ห่วงอนามัย',                 adp: 'FP001',   icd10: ['Z301'], icd9: '697',  limit: { kind: 'visit', max: 1,  years: 1 }, exclude: ['WALKIN'] },
    'fp-implant-insert': { name: 'ฝังยาคุมกำเนิด',                adp: 'FP002_1', icd10: ['Z308'], icd9: '9923', limit: { kind: 'visit', max: 1,  years: 3 }, exclude: ['WALKIN','ER-EXT'] },
    'fp-implant-remove': { name: 'ถอดยาฝังคุมกำเนิด',             adp: 'FP002_2', icd10: ['Z308'], icd9: '9923', limit: { kind: 'visit', max: 1,  years: 3 }, exclude: ['WALKIN','ER-EXT'] }
};

app.post('/api/get-feeschedule-family-planning', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, sub } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const age = fsAgeExpr(isPg);

        const S = FP_SUBS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนูย่อย: ' + sub });

        const yn = (cond) => `CASE WHEN ${cond} THEN 'Y' ELSE 'N' END`;

        // ---- ลำดับ 1 : ADP ของเมนู (ตัวกรองฐาน) ----
        const adpCond = S.adp
            ? `AND EXISTS (SELECT 1 FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                           WHERE o.vn = ov.vn AND n.nhso_adp_code = '${S.adp}')`
            : '';

        // ---- ลำดับ 2 : วินิจฉัย / ICD9 (ผลตรวจ) ----
        // ICD9 นับได้ทั้ง doctor_operation.icd9 และ ovstdiag.icd10 เพื่อไม่ให้ขึ้น "ขาด" ผิด
        // ส่วน Tools เพิ่มข้อมูลจะเขียนลง ovstdiag เหมือนกองทุน HD
        const hasDx = S.icd10
            ? `EXISTS (SELECT 1 FROM ovstdiag dd WHERE dd.vn = ov.vn AND dd.icd10 IN (${S.icd10.map(c => `'${c}'`).join(',')}))`
            : `1=1`;
        const hasIcd9 = S.icd9
            ? `(EXISTS (SELECT 1 FROM doctor_operation dq WHERE dq.vn = ov.vn AND dq.icd9 = '${S.icd9}')
                OR EXISTS (SELECT 1 FROM ovstdiag dv WHERE dv.vn = ov.vn AND dv.icd10 = '${S.icd9}'))`
            : `1=1`;

        // ---- ลำดับ 3 : ADP ที่ห้ามมี (ผลตรวจ) ----
        const exList = (S.exclude || []).map(c => `'${c}'`).join(',');
        const hasBadAdp = exList
            ? `EXISTS (SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                       WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${exList}))`
            : `1=0`;

        // ---- เพดานจำนวน ----
        let periodCond = '', periodLabel = '';
        if (S.limit) {
            if (S.limit.years === 1) {
                periodCond = isPg
                    ? `EXTRACT(YEAR FROM oc.vstdate) = EXTRACT(YEAR FROM ov.vstdate)`
                    : `YEAR(oc.vstdate) = YEAR(ov.vstdate)`;
                periodLabel = 'ในปีปฏิทินเดียวกัน';
            } else {
                periodCond = isPg
                    ? `oc.vstdate BETWEEN (ov.vstdate - INTERVAL '${S.limit.years} years') AND ov.vstdate`
                    : `oc.vstdate BETWEEN DATE_SUB(ov.vstdate, INTERVAL ${S.limit.years} YEAR) AND ov.vstdate`;
                periodLabel = `ย้อนหลัง ${S.limit.years} ปี`;
            }
        }
        let usedExpr = `0`, usedLabel = 'สะสม', limitText = 'ไม่กำหนด', overExpr = `1=0`;
        if (S.limit) {
            const inner = `FROM opitemrece oc
                           JOIN nondrugitems nc ON nc.icode = oc.icode
                           WHERE oc.hn = ov.hn AND nc.nhso_adp_code = '${S.adp}' AND ${periodCond}`;
            if (S.limit.kind === 'qty') {
                usedExpr = `(SELECT COALESCE(SUM(oc.qty), 0) ${inner})`;
                usedLabel = `QTY สะสม ${periodLabel}`;
                limitText = `ไม่เกิน ${S.limit.max} ${periodLabel}`;
            } else {
                usedExpr = `(SELECT COUNT(DISTINCT oc.vn) ${inner})`;
                usedLabel = `จำนวนครั้งสะสม ${periodLabel}`;
                limitText = `ไม่เกิน ${S.limit.max} ครั้ง ${periodLabel}`;
            }
            overExpr = `${usedExpr} > ${S.limit.max}`;
        }

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const icd9Agg = fsAgg(isPg, 'dop.icd9', `FROM doctor_operation dop WHERE dop.vn = ov.vn AND dop.icd9 IS NOT NULL AND dop.icd9 <> ''`);
        const badAdpAgg = exList
            ? fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${exList})`)
            : `''`;
        const adpItemAgg = S.adp
            ? fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = '${S.adp}'`)
            : `''`;
        const adpQtyExpr = S.adp
            ? `(SELECT COALESCE(SUM(o6.qty), 0) FROM opitemrece o6 JOIN nondrugitems n6 ON n6.icode = o6.icode WHERE o6.vn = ov.vn AND n6.nhso_adp_code = '${S.adp}')`
            : `0`;
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.sex                                    AS "เพศ",
                pt.birthday                               AS "วันเกิด",
                ${age}                                    AS "อายุ (ปี)",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${adpItemAgg}                             AS "รายการ ADP ${S.adp || '-'}",
                ${adpQtyExpr}                             AS "QTY ในวิสิตนี้",
                ${usedExpr}                               AS "${usedLabel}",
                ${yn(overExpr)}                           AS "f_over",
                ${yn(hasDx)}                              AS "f_dx",
                ${yn(hasIcd9)}                            AS "f_icd9",
                ${yn(hasBadAdp)}                          AS "f_bad",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${icd9Agg}                                AS "ICD9 ในวิสิต",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL','OFC','SSS'))
                AND pt.nationality = '99'
                AND pt.sex = '2'
                AND ${age} BETWEEN 15 AND 49
                ${adpCond}
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));

        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';
        const rows = raw.map(r => {
            const missing = [];
            if (S.icd10 && !Y(r.f_dx))  missing.push('วินิจฉัย ' + S.icd10.join('/'));
            if (S.icd9  && !Y(r.f_icd9)) missing.push('ICD9 ' + S.icd9);
            const bad = Y(r.f_bad);

            const problems = missing.slice();
            if (bad) problems.push('ต้องตัด ' + (S.exclude || []).join('/'));

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'], 'อายุ (ปี)': r['อายุ (ปี)'], 'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'], 'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': missing.length ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N'
            };
            o['รายการ ADP ' + (S.adp || '-')] = r['รายการ ADP ' + (S.adp || '-')];
            o['QTY ในวิสิตนี้'] = r['QTY ในวิสิตนี้'];
            o[usedLabel] = r[usedLabel];
            o['สถานะเพดาน'] = S.limit ? (Y(r.f_over) ? 'เกินเพดาน' : 'ปกติ') : '-';
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['ICD9 ในวิสิต'] = r['ICD9 ในวิสิต'];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            o['_bad'] = [].concat(
                missing.length ? ['ICD10 ในวิสิต', 'ICD9 ในวิสิต'] : [],
                bad ? ['ADP ที่ต้องตัด'] : []);
            return o;
        });

        const needFix = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;
        const over = rows.filter(r => r['สถานะเพดาน'] === 'เกินเพดาน').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, overLimit: over, limitText,
            cuttable: !!needCut, addCodes: { icd10: S.icd10, icd9: S.icd9 }, excludeCodes: S.exclude || []
        });
    } catch (error) {
        console.error('feeschedule-family-planning error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุนส่งยาทางไปรษณีย์
// ----------------------------------------------------------------------------
//   1. คนไทยเท่านั้น patient.nationality = '99'
//   2. สิทธิ pttype.hipdata_code IN ('UCS','WEL')
//   3. ต้องมีวินิจฉัย (รหัสอะไรก็ได้ แต่ต้องไม่ว่าง)
//   4. ต้องมีค่าใช้จ่าย ADP = 'DRUGP'
//   5. ต้องไม่มี ADP 'WALKIN' / 'ER-EXT' — "ถ้ามีให้ตัดออก"
//
// ข้อ 5 ไม่ได้ใช้กรองแถวทิ้ง เพราะถ้ากรองออกก็จะไม่เห็นและตัดไม่ได้
// จึงดึงมาทั้งหมดแล้วติดธงไว้ ให้เลือกตัดผ่าน /api/delete-feeschedule-walkin-items
// ============================================================================
app.post('/api/get-feeschedule-postal', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, excludeCancerClinic } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn AND d2.icd10 IS NOT NULL AND d2.icd10 <> ''`);
        const adpItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = 'DRUGP'`);
        const walkinAgg = fsAgg(isPg, 'n5.nhso_adp_code', `FROM opitemrece o5 JOIN nondrugitems n5 ON n5.icode = o5.icode WHERE o5.vn = ov.vn AND n5.nhso_adp_code IN ('WALKIN','ER-EXT')`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const hasWalkin = `EXISTS (
                    SELECT 1 FROM opitemrece o2
                    JOIN nondrugitems n2 ON n2.icode = o2.icode
                    WHERE o2.vn = ov.vn AND n2.nhso_adp_code IN ('WALKIN','ER-EXT')
                )`;

        // ตัดคนไข้มะเร็ง: HN ที่เป็นสมาชิกคลินิกซึ่ง clinic.hosxp_clinic_type_id = 7
        const cancerClinicCond = excludeCancerClinic
            ? `AND NOT EXISTS (
                    SELECT 1 FROM clinicmember cm
                    JOIN clinic cl ON cl.clinic = cm.clinic
                    WHERE cm.hn = ov.hn AND cl.hosxp_clinic_type_id = '7'
                )`
            : '';

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${adpItemAgg}                             AS "รายการ ADP DRUGP",
                ${walkinAgg}                              AS "WALKIN/ER-EXT ที่พบ",
                CASE WHEN ${hasWalkin} THEN 'ต้องตัดออก' ELSE 'ผ่าน' END AS "สถานะ",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL'))
                AND pt.nationality = '99'
                AND EXISTS (
                    SELECT 1 FROM ovstdiag d
                    WHERE d.vn = ov.vn AND d.icd10 IS NOT NULL AND d.icd10 <> ''
                )
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = 'DRUGP'
                )
                ${cancerClinicCond}
            ORDER BY ov.vstdate, ov.vn
        `;

        const rows = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const needCut = rows.filter(r => r['สถานะ'] === 'ต้องตัดออก').length;
        res.json({ success: true, data: rows, count: rows.length, needCut, cuttable: true });
    } catch (error) {
        console.error('feeschedule-postal error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ลบรายการ ADP WALKIN / ER-EXT ออกจาก opitemrece ตาม VN ที่เลือก
// (ใช้กับเมนูกองทุนส่งยาทางไปรษณีย์ — ข้อ "ถ้ามีให้ตัดออก")
app.post('/api/delete-feeschedule-walkin-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const SUB = `SELECT icode FROM nondrugitems WHERE nhso_adp_code IN ('WALKIN','ER-EXT')`;
        let deleted = 0, removedRows = 0, failed = 0;
        const errors = [];

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    const r = await client.query(`DELETE FROM opitemrece WHERE vn = $1 AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.rowCount || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    const [r] = await connection.execute(`DELETE FROM opitemrece WHERE vn = ? AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.affectedRows || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }

        res.json({ success: true, deleted, removedRows, failed, errors });
    } catch (error) {
        console.error('delete-feeschedule-walkin-items error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ลบค่าใช้จ่าย ADP ของกองทุนเองออกจากวิสิตที่เลือก
// ----------------------------------------------------------------------------
// ใช้กับกองทุนที่สเปกเขียนว่า "ถ้าไม่มีวินิจฉัยที่ต้องมี จะเพิ่มวินิจฉัยหรือเลือกลบก็ได้"
// (กองทุนฝังเข็ม ลำดับที่ 4) — ลบคือถอดรายการค่าใช้จ่ายของกองทุนออกจากวิสิต
// เพื่อไม่ให้วิสิตนั้นถูกส่งเบิก
//
// กันพลาด: ลบให้เฉพาะวิสิตที่ยังมีวินิจฉัยขาดอยู่จริง ณ เวลาที่กดเท่านั้น
// วิสิตที่ข้อมูลครบแล้วจะข้ามไป ไม่ไปถอดค่าใช้จ่ายที่เบิกได้อยู่แล้วทิ้ง
// ประเมินใหม่ฝั่ง server ทุกครั้ง ไม่เชื่อสถานะที่หน้าเว็บส่งมา
app.post('/api/delete-feeschedule-simple-adp', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันชนกับคำขอเขียนอื่น
    try {
        const { host, port, database, user, password, type, vns, sub } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const S = SIMPLE_FUNDS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนู: ' + sub });
        if (!S.cutOwnAdp) return res.json({ success: false, error: 'เมนูนี้ไม่รองรับการลบค่าใช้จ่ายของกองทุน' });
        if (!S.adp || !S.adp.length) return res.json({ success: false, error: 'เมนูนี้ไม่ได้คัดกรองด้วย ADP code' });

        // เงื่อนไขที่ Tools เติมให้ได้ ใช้เป็นตัวตัดสินว่าวิสิตนี้ยัง "ข้อมูลไม่ครบ" อยู่ไหม
        const fixable = (S.checks || []).filter(c => c.fixable !== false);

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? ('$' + n) : '?';

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let removedRows = 0, done = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, removed: 0, skip: null, error: null };
                try {
                    // กลุ่มไหนมีรหัสใดรหัสหนึ่งอยู่แล้วถือว่าผ่าน
                    let missing = 0;
                    for (const c of fixable) {
                        const marks = c.codes.map((_, i) => P(i + 2)).join(',');
                        let hit = await q(
                            `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 IN (${marks})`,
                            [vn].concat(c.codes));
                        if (!hit.length) {
                            hit = await q(
                                `SELECT 1 AS x FROM doctor_operation WHERE vn = ${P(1)} AND icd9 IN (${marks})`,
                                [vn].concat(c.codes));
                        }
                        if (!hit.length) missing++;
                    }
                    if (!missing) {
                        detail.skip = 'ข้อมูลวินิจฉัยครบแล้ว ไม่ได้ลบค่าใช้จ่ายให้';
                        skipped++;
                        results.push(detail);
                        continue;
                    }

                    // DELETE ต้องรู้จำนวนแถวที่ลบ จึงไม่ผ่าน q() ที่คืนเฉพาะ rows
                    const marks = S.adp.map((_, i) => P(i + 2)).join(',');
                    const del = `DELETE FROM opitemrece WHERE vn = ${P(1)} AND icode IN (
                            SELECT icode FROM nondrugitems WHERE nhso_adp_code IN (${marks}))`;
                    const args = [vn].concat(S.adp);
                    let n;
                    if (isPg) {
                        n = (await conn.query(del, args)).rowCount || 0;
                    } else {
                        const [r] = await conn.execute(del, args);
                        n = r.affectedRows || 0;
                    }
                    detail.removed = n;
                    removedRows += n;
                    done++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({
            success: true,
            deleted: done, removedRows, skipped, failed, errors, results,
            adp: S.adp.join('/')
        });
    } catch (error) {
        console.error('delete-feeschedule-simple-adp error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});


// ============================================================================
// Fee Schedule — กองทุน ER คุณภาพ (สำหรับ รพ. ที่ไม่ได้ใช้หน้าจอ ER)
// ============================================================================

// ---- ตั้งค่าเฉพาะกองทุนนี้ เก็บเป็นไฟล์ข้าง server.exe เหมือน preex-token.json ----
const ER_SETTINGS_FILE = path.join(staticDir, 'preex-er-settings.json');

function readErSettings() {
    try {
        const o = JSON.parse(fs.readFileSync(ER_SETTINGS_FILE, 'utf8'));
        return { mouHospcodes: Array.isArray(o.mouHospcodes) ? o.mouHospcodes : [] };
    } catch (e) {
        return { mouHospcodes: [] };
    }
}

app.post('/api/er-settings-get', (req, res) => {
    res.json({ success: true, ...readErSettings() });
});

// รายชื่อสถานพยาบาลนอกสังกัด สธ. ที่ทำ MOU กับ รพ.
app.post('/api/er-settings-save', (req, res) => {
    try {
        const list = (req.body && req.body.mouHospcodes) || [];
        const clean = list
            .map(x => String(x).trim())
            .filter(x => x.length > 0 && /^[A-Za-z0-9_-]+$/.test(x));
        fs.writeFileSync(ER_SETTINGS_FILE, JSON.stringify({ mouHospcodes: clean }, null, 2), 'utf8');
        res.json({ success: true, mouHospcodes: clean });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// ---- ผูกกองทุน Fee Schedule กับห้องตรวจ ----
// รูปแบบที่เก็บ: { map: { "ชื่อกองทุน": ["depcode", ...] }, na: ["ชื่อกองทุน", ...] }
//   map = ห้องตรวจที่ผูกไว้   ->  สถานะ "ผูก feeschedule แล้ว"
//   na  = กองทุนที่ รพ. ไม่มีบริการนี้
//   ไม่อยู่ในทั้งสองอย่าง -> "ยังไม่ได้ผูก" (ค่าเริ่มต้น)
const FS_DEPT_FILE = path.join(staticDir, 'preex-feeschedule-dept.json');

function readFsDept() {
    try {
        const o = JSON.parse(fs.readFileSync(FS_DEPT_FILE, 'utf8'));
        return {
            map: (o && typeof o.map === 'object' && o.map) ? o.map : {},
            na: (o && Array.isArray(o.na)) ? o.na : []
        };
    } catch (e) {
        return { map: {}, na: [] };   // ยังไม่เคยตั้งค่า
    }
}

app.post('/api/feeschedule-dept-map-get', (req, res) => {
    const d = readFsDept();
    res.json({ success: true, map: d.map, na: d.na });
});

app.post('/api/feeschedule-dept-map-save', (req, res) => {
    try {
        const okKey = k => /^[A-Za-z0-9_-]{1,64}$/.test(k);
        const src = (req.body && req.body.map) || {};
        const clean = {};
        Object.keys(src).forEach(k => {
            // กันค่าแปลกปลอม รับเฉพาะชื่อกองทุนและรหัสห้องตรวจที่เป็นตัวอักษร/ตัวเลขเท่านั้น
            if (!okKey(k)) return;
            const list = Array.isArray(src[k]) ? src[k] : [];
            const deps = [];
            list.forEach(d => {
                const v = String(d).trim();
                if (v && /^[A-Za-z0-9_-]{1,32}$/.test(v) && deps.indexOf(v) === -1) deps.push(v);
            });
            if (deps.length) clean[k] = deps;
        });

        const naSrc = (req.body && Array.isArray(req.body.na)) ? req.body.na : [];
        const na = [];
        naSrc.forEach(k => {
            const v = String(k).trim();
            // ผูกห้องตรวจไว้แล้วถือว่าใช้บริการนี้อยู่ จึงไม่นับเป็น "ไม่มีบริการ"
            if (okKey(v) && !clean[v] && na.indexOf(v) === -1) na.push(v);
        });

        fs.writeFileSync(FS_DEPT_FILE, JSON.stringify({ map: clean, na: na }, null, 2), 'utf8');
        res.json({ success: true, map: clean, na: na });
    } catch (error) {
        console.error('feeschedule-dept-map-save error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ---- ตรวจสอบรหัส ADP ของแต่ละกองทุน ว่าตั้งไว้ในฐานข้อมูลแล้วหรือยัง ----
// รายชื่อกองทุนสร้างจากนิยามจริงที่ระบบใช้ค้นหา (SIMPLE_FUNDS / FP_SUBS)
// กองทุนที่เขียน endpoint แยกและรหัสกระจายอยู่ในโค้ด ระบุไว้ที่ FS_ADP_EXTRA
const FS_ADP_EXTRA = [
    { key: 'mammogram',        name: 'แมมโมแกรม + อัลตราซาวด์',        codes: ['42333'] },
    { key: 'dental-anc',       name: 'ทันตกรรมในหญิงตั้งครรภ์',        codes: ['30008', '30009'] },
    { key: 'iron-supplement',  name: 'ยาเม็ดเสริมธาตุเหล็ก',           codes: ['14001'] },
    { key: 'er-quality',       name: 'ER คุณภาพ',                      codes: ['ER-EXT'], note: 'ER-EXT ต้องมี · WALKIN ต้องไม่มี' },
    { key: 'postal-drug',      name: 'ส่งยาทางไปรษณีย์',               codes: ['DRUGP'] },
    { key: 'hd-dialysis',      name: 'ฟอกเลือดด้วยเครื่องไตเทียม (HD)', codes: ['HD0001','HD0002','HD0003','HD0004','HD0005','4905'] },
    { key: 'dm-remission',     name: 'DM REMISSION',                   codes: ['32401'] },
    { key: 'opa-out-province', name: 'OP Anywhere ต่างจังหวัด',        codes: [], note: 'ไม่ใช้รหัส ADP — คัดจาก nhso_adp_type_id = 5 และต้องไม่ใช่ WALKIN' },
    { key: 'opa-in-province',  name: 'OP Anywhere ในจังหวัด',          codes: [], note: 'ไม่ใช้รหัส ADP — คัดจาก nhso_adp_type_id = 5 และต้องไม่ใช่ WALKIN' },
    { key: 'ca-cancer',        name: 'CA CANCER',                      codes: ['CANCER','55020','55021'], prefix: ['RTX'], note: 'มีรหัสขึ้นต้นด้วย RTX ด้วย' },
    { key: 'palliative',       name: 'ประคับประคอง (Palliative care)',
      codes: ['Cons01','Eva001','52321','PALOC','55811','55812','PALDS','30001'],
      note: 'Cons01+Eva001 ต้องมีครบทั้งคู่ · 52321 เปลี่ยนเป็น PALOC · 55811/55812 เปลี่ยนเป็น PALDS · 30001 ต้องมี' }
];

// รวมรายชื่อกองทุนทั้งหมดพร้อมรหัส ADP ที่ใช้
function fsFundAdpList() {
    const out = [];
    FS_ADP_EXTRA.forEach(x => out.push(Object.assign({ source: 'custom' }, x)));

    Object.keys(FP_SUBS).forEach(k => {
        const S = FP_SUBS[k];
        const key = (k === 'all') ? 'fp-all' : k;
        const codes = S.adp == null ? [] : (Array.isArray(S.adp) ? S.adp : [S.adp]);
        out.push({ key, name: S.name, codes, source: 'fp',
                   note: codes.length ? null : 'หัวข้อรวม ไม่กรองด้วย ADP' });
    });

    Object.keys(SIMPLE_FUNDS).forEach(k => {
        const S = SIMPLE_FUNDS[k];
        const codes = Array.isArray(S.adp) ? S.adp.slice() : [];
        out.push({ key: k, name: S.name, codes, source: 'simple',
                   note: codes.length ? null : 'ไม่ใช้รหัส ADP — คัดด้วยเงื่อนไขอื่น' });
    });
    return out;
}

app.post('/api/feeschedule-adp-check', async (req, res) => {
    try {
        const cfg = req.body;
        const funds = fsFundAdpList();

        // รวมรหัสทั้งหมดที่ต้องตรวจ ยิงครั้งเดียว
        const all = [];
        funds.forEach(f => f.codes.forEach(c => { if (all.indexOf(c) === -1) all.push(c); }));

        const found = {};   // code -> { nondrug, nondrugActive, drug, drugActive }
        if (all.length) {
            const list = all.map(c => "'" + String(c).replace(/'/g, "''") + "'").join(',');
            const nd = await fsRun(cfg, `SELECT nhso_adp_code AS code, COUNT(*) AS n,
                       SUM(CASE WHEN istatus = 'Y' THEN 1 ELSE 0 END) AS act
                FROM nondrugitems WHERE nhso_adp_code IN (${list}) GROUP BY nhso_adp_code`, []);
            nd.forEach(r => {
                const c = String(r.code).trim();
                found[c] = found[c] || {};
                found[c].nondrug = Number(r.n) || 0;
                found[c].nondrugActive = Number(r.act) || 0;
            });
            // ยาบางกองทุนผูก ADP ไว้ที่ drugitems เช่นเมทาโดน HC07
            try {
                const dr = await fsRun(cfg, `SELECT nhso_adp_code AS code, COUNT(*) AS n,
                           SUM(CASE WHEN istatus = 'Y' THEN 1 ELSE 0 END) AS act
                    FROM drugitems WHERE nhso_adp_code IN (${list}) GROUP BY nhso_adp_code`, []);
                dr.forEach(r => {
                    const c = String(r.code).trim();
                    found[c] = found[c] || {};
                    found[c].drug = Number(r.n) || 0;
                    found[c].drugActive = Number(r.act) || 0;
                });
            } catch (e) { /* ฐานข้อมูลบางรุ่นไม่มีคอลัมน์นี้ใน drugitems */ }
        }

        // รหัสแบบขึ้นต้น เช่น RTX ของกองทุน CA CANCER
        const prefixHit = {};
        for (const f of funds) {
            for (const p of (f.prefix || [])) {
                if (prefixHit[p] !== undefined) continue;
                const r = await fsRun(cfg, `SELECT COUNT(*) AS n FROM nondrugitems
                    WHERE nhso_adp_code LIKE '${String(p).replace(/'/g, "''")}%'`, []);
                prefixHit[p] = Number(r[0] && (r[0].n !== undefined ? r[0].n : r[0].count)) || 0;
            }
        }

        const data = funds.map(f => ({
            key: f.key,
            name: f.name,
            note: f.note || null,
            codes: f.codes.map(c => {
                const g = found[c] || {};
                const nd = g.nondrug || 0, dr = g.drug || 0;
                const ndAct = g.nondrugActive || 0, drAct = g.drugActive || 0;
                return {
                    code: c,
                    nondrug: nd,
                    nondrugActive: ndAct,
                    drug: dr,
                    drugActive: drAct,
                    ok: (nd + dr) > 0,
                    // มีรายการแล้วแต่ถูกปิดใช้งานไว้ทั้งหมด
                    inactive: (nd + dr) > 0 && (ndAct + drAct) === 0
                };
            }),
            prefix: (f.prefix || []).map(p => ({ prefix: p, n: prefixHit[p] || 0, ok: (prefixHit[p] || 0) > 0 }))
        }));

        res.json({ success: true, data, count: data.length });
    } catch (error) {
        console.error('feeschedule-adp-check error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ---- dropdown ห้องตรวจ ----
app.post('/api/get-kskdepartment-list', async (req, res) => {
    try {
        const rows = await fsRun(req.body, `
            SELECT depcode, department
            FROM kskdepartment
            WHERE depcode_active = 'Y'
            ORDER BY department
        `, []);
        res.json({ success: true, data: rows, count: rows.length });
    } catch (error) {
        console.error('kskdepartment-list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ============================================================================
// รวม VN — ขั้นค้นหา: หา HN ที่มีหลาย VN ในวันเดียวกัน
// ----------------------------------------------------------------------------
// endpoint นี้อ่านอย่างเดียว ไม่เขียนอะไรลงฐานข้อมูลเลย
// เงื่อนไขการจับกลุ่ม: HN เดียวกัน และ ovst.vstdate วันเดียวกันเท่านั้น
// เลือกช่วงวันที่กว้างแค่ไหนก็ได้ แต่จะไม่จับ VN ข้ามวันมารวมกัน
//
// คืน dupIcd10 มาด้วย = รหัส ICD10 ที่โผล่ในมากกว่าหนึ่ง VN ของกลุ่มนั้น
// เพราะ ovstdiag มี unique index (icd10, vn) ถ้าย้ายมารวมใน VN เดียวจะชนกัน
// ต้องให้คนตัดสินใจก่อนว่าจะเอาอันไหน ไม่ใช่ให้โปรแกรมเดาเอง
// ============================================================================
// กลุ่มสิทธิที่ยกเว้นไว้ตามเงื่อนไขงาน ไม่เอาเข้าการรวม VN
// ใช้สองที่: เป็นค่าเริ่มต้นที่ไม่ติ๊กให้บนหน้าจอ และเป็นตัวกรองตอนที่ผู้ใช้
// ไม่ได้เลือกสิทธิเจาะจง (ไม่เลือก = ทุกสิทธิ แต่ยังยกเว้นกลุ่มนี้อยู่)
// ถ้าผู้ใช้ติ๊กเลือกสิทธิในกลุ่มนี้มาเอง ถือว่าตั้งใจ จะนำมารวมให้
const MV_DEFAULT_SKIP_HIP = ['OFC', 'SSS', 'SSI'];
const MV_SKIP_HIPDATA = MV_DEFAULT_SKIP_HIP.map(x => `'${x}'`).join(',');
const mvSkipHipSql = (alias) =>
    `NOT EXISTS (SELECT 1 FROM pttype pf WHERE pf.pttype = ${alias}.pttype
                  AND pf.hipdata_code IN (${MV_SKIP_HIPDATA}))`;

// สิทธิที่ดูจาก "ชื่อสิทธิ" แล้วตัดออกเสมอ ไม่นับว่าเป็น VN ซ้ำ
//   HD  = ฟอกเลือด คนไข้มาแยกวิสิตเป็นปกติอยู่แล้ว ไม่ใช่ความผิดพลาด
//   พรบ = ผู้ประสบภัยจากรถ เบิกคนละทางกัน ไม่เอาเข้าการรวม
// เงื่อนไขนี้ตัดทิ้งเสมอ ต่อให้ผู้ใช้ติ๊กเลือกสิทธินั้นมาเองก็ตาม
// ชื่อ HD เทียบแบบไม่สนตัวพิมพ์ ส่วนภาษาไทยเทียบตรงตัว
const MV_SKIP_NAME_LIKE = [
    `UPPER(COALESCE(ph.name, '')) LIKE '%HD%'`,
    `COALESCE(ph.name, '') LIKE '%พรบ%'`,
    `COALESCE(ph.name, '') LIKE '%พ.ร.บ%'`
].join(' OR ');
const mvSkipNameSql = (alias) =>
    `NOT EXISTS (SELECT 1 FROM pttype ph WHERE ph.pttype = ${alias}.pttype
                  AND (${MV_SKIP_NAME_LIKE}))`;

// สิทธิที่ไม่ได้ระบุรหัส (hipdata_code เป็นค่าว่าง) ใช้คำนี้แทนเวลาเลือก
const MV_NULL_CODE = '__NULL__';

// เงื่อนไขสิทธิที่ใช้ร่วมกันทุกคิวรี่ของงานรวม VN
//   ส่ง codes มา = เอาเฉพาะสิทธิที่เลือก
//   ไม่ส่งมา     = เอาทุกสิทธิ แต่ยังยกเว้น OFC/SSS/SSI และสิทธิ HD ตามเงื่อนไข
// รหัสมาจากฝั่งผู้ใช้ จึงกรองด้วย regex ก่อนเสมอ ไม่ให้มีอะไรแปลกปลอมหลุดเข้า SQL
function mvFilterSql(alias, codes) {
    // codes = รหัสสิทธิรายตัว (ovst.pttype) ที่ผู้ใช้ติ๊กเลือก ไม่ใช่กลุ่มสิทธิ (hipdata_code)
    // คอลัมน์เป็น char(2) จึงเทียบด้วย TRIM กันเรื่องช่องว่างต่อท้าย
    const list = (Array.isArray(codes) ? codes : [])
        .map(c => String(c == null ? '' : c).trim())
        .filter(c => /^[A-Za-z0-9]{1,4}$/.test(c))
        .slice(0, 80);
    // ไม่ได้เลือกสิทธิไว้เลย = เอาทุกสิทธิ ไม่ใช่ไม่เอาอะไรเลย
    // แต่ยังยกเว้นกลุ่มสิทธิตามเงื่อนไขงาน (OFC/SSS/SSI) และสิทธิ HD อยู่เหมือนเดิม
    if (!list.length) return `${mvSkipHipSql(alias)} AND ${mvSkipNameSql(alias)}`;
    const inList = [...new Set(list)].map(c => `'${mvLit(c)}'`).join(',');
    // สิทธิ HD ตัดทิ้งเสมอ เผื่อค่าที่ผู้ใช้จำไว้ตั้งแต่ก่อนมีกฎนี้ยังมีติดมา
    return `TRIM(${alias}.pttype) IN (${inList}) AND ${mvSkipNameSql(alias)}`;
}

// ห้องที่ถือว่าเป็น "ห้องซักประวัติ" ให้ยึดเป็น VN ปลายทางเสมอ
const MV_KEEP_ROOM = 'ซักประวัติ';
// ลำดับการเลือกปลายทาง: ห้องซักประวัติมาก่อน แล้วค่อยดูว่าใครมารับบริการก่อน
// ksk = ตาราง kskdepartment ที่ join เข้ามาด้วย depcode = ovst.main_dep
const mvOrderSql = (o, ksk) =>
    `CASE WHEN COALESCE(${ksk}.department, '') LIKE '%${MV_KEEP_ROOM}%' THEN 0 ELSE 1 END,
     ${o}.vsttime, ${o}.vn`;

// ค่าที่บันทึกลง ovst_cancel ตอนลบวิสิตต้นทาง
const MV_CANCEL_STAFF  = 'eclaim';
const MV_CANCEL_REASON = 'รวม vn ส่ง eclaim';

// ---------------------------------------------------------------------------
// ตัวช่วยของงานรวม VN
// ---------------------------------------------------------------------------

// หา VN ปลายทางและ VN ต้นทางของกลุ่ม (HN + วันที่รับบริการ)
// ปลายทาง = มารับบริการก่อน (vsttime น้อยสุด) เวลาเท่ากันใช้เลข vn น้อยสุด
async function mvGroupVns(cfg, hn, vstdate) {
    const isPg = cfg.type === 'postgresql';
    const P = (n) => isPg ? `$${n}` : '?';
    const rows = await fsRun(cfg,
        `SELECT o.vn, o.vsttime FROM ovst o
           LEFT JOIN kskdepartment ksk ON ksk.depcode = o.main_dep
          WHERE o.hn = ${P(1)} AND o.vstdate = ${P(2)}
            AND ${mvFilterSql('o', cfg.hipdata)}
          ORDER BY ${mvOrderSql('o', 'ksk')}`, [hn, vstdate]);
    const vns = rows.map(r => String(r.vn == null ? '' : r.vn)).filter(Boolean);
    return { target: vns[0] || null, sources: vns.slice(1), all: vns };
}

// ตารางที่ต้องย้าย = มีคอลัมน์ vn และมีข้อมูลจริง (ไม่รวม ovst/ovstdiag ที่จัดการแยก)
// พร้อมคีย์ของ unique index ที่มี vn อยู่ด้วย ใช้ดูว่าแถวไหนจะชนกับปลายทาง
let _mvTableCache = null;
async function mvTables(cfg) {
    if (_mvTableCache) return _mvTableCache;
    const list = await fsRun(cfg, `
        SELECT s.relname AS tbl FROM pg_stat_user_tables s
         WHERE s.n_live_tup > 0 AND EXISTS (
           SELECT 1 FROM information_schema.columns c
            WHERE c.table_schema = 'public' AND c.table_name = s.relname
              AND c.column_name = 'vn')`, []);
    // ovst/ovstdiag/ovst_cancel จัดการแยก ไม่เอามาเข้าลูปย้ายแบบทั่วไป
    //   ovst        - ลบแถวต้นทางทิ้งท้ายสุด
    //   ovstdiag    - มีกติกา diagtype ของตัวเอง
    //   ovst_cancel - ไม่ได้ย้าย แต่ 'เพิ่ม' แถวของ VN ที่ถูกลบเข้าไปเป็นประวัติการยกเลิก
    // ตารางสำรองที่ HOSxP ทิ้งไว้ (bak_1899_*) ไม่ย้ายให้
    //   1. มันคือภาพข้อมูล ณ วันที่สำรองไว้ การไปแก้ vn ในนั้นทำให้ของสำรองเพี้ยน
    //   2. รวมกัน 8.1 ล้านแถว และไม่มี index ที่ vn ทุกคำสั่งต้องสแกนทั้งตาราง
    //      ทดสอบแล้วรวมกลุ่มเดียวใช้เวลาเกิน 10 นาที และถือ lock ตารางจริงไว้ตลอด
    //      ซึ่งไปขวางเจ้าหน้าที่ที่กำลังใช้ HOSxP อยู่
    // ถ้าต้องการให้ย้ายด้วยจริง ๆ ให้เอาเงื่อนไข bak_1899_ ออกจากบรรทัดล่าง
    const names = list.map(r => String(r.tbl))
        .filter(t => t !== 'ovst' && t !== 'ovstdiag' && t !== 'ovst_cancel')
        .filter(t => t.indexOf('bak_1899_') !== 0);

    const uq = await fsRun(cfg, `
        SELECT t.relname AS tbl, array_agg(a.attname ORDER BY k.ord) AS cols
          FROM pg_index idx
          JOIN pg_class i ON i.oid = idx.indexrelid
          JOIN pg_class t ON t.oid = idx.indrelid
          JOIN unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         WHERE idx.indisunique AND t.relname = ANY($1::text[])
         GROUP BY t.relname, i.relname
        HAVING 'vn' = ANY(array_agg(a.attname))`, [names]);

    const uqBy = {};
    uq.forEach(r => {
        // array_agg คืนมาเป็น array ของ JS ก็ได้ หรือเป็นข้อความ {a,b} ก็ได้
        // แล้วแต่ไดรเวอร์/รุ่น จึงรองรับทั้งสองแบบ
        const raw = r.cols;
        const arr = Array.isArray(raw)
            ? raw
            : String(raw == null ? '' : raw).replace(/^\{|\}$/g, '').split(',');
        const cols = arr.map(x => String(x).replace(/^"|"$/g, '').trim())
                        .filter(c => c && c !== 'vn');
        (uqBy[String(r.tbl)] = uqBy[String(r.tbl)] || []).push(cols);
    });
    _mvTableCache = names.map(t => ({ tbl: t, uniques: uqBy[t] || [] }));
    return _mvTableCache;
}

// ถามครั้งเดียวว่าตารางไหนมีข้อมูลของ VN ชุดนี้บ้าง
// รวบ ~195 คำสั่งให้เหลือคำสั่งเดียวด้วย UNION ALL
// ตารางที่ไม่มีข้อมูลเลยก็ไม่ต้องไปแตะทั้งตอนวางแผนและตอนรวม
// ใส่ค่าเป็นข้อความใน SQL อย่างปลอดภัย (ชื่อตารางมาจาก catalog อยู่แล้ว แต่กันไว้อีกชั้น)
const mvLit = (v) => String(v).split("'").join("''");

// ---------------------------------------------------------------------------
// ตารางเก็บประวัติการรวม VN — ของโปรแกรมนี้เอง ไม่ใช่ตารางของ HOSxP
// เก็บไว้ให้งานบัญชีตรวจย้อนหลังได้ว่า HN ไหน วันไหน เคยมีกี่ VN
// VN ไหนถูกรวม รวมไว้กับ VN ไหน และใครเป็นคนกดรวม
// ---------------------------------------------------------------------------
const MV_LOG_TABLE = 'preex_merge_vn_log';
let _mvLogReady = false;
async function mvEnsureLogTable(cfg) {
    if (_mvLogReady) return;
    await fsRun(cfg, `
        CREATE TABLE IF NOT EXISTS ${MV_LOG_TABLE} (
            id           bigserial PRIMARY KEY,
            merged_at    timestamp NOT NULL DEFAULT NOW(),
            merged_by    varchar(100),
            hn           varchar(20),
            vstdate      date,
            vn_count     integer,
            target_vn    varchar(20),
            source_vns   text,
            moved_rows   integer,
            dropped_rows integer
        )`, []);
    // คอลัมน์ที่เพิ่มทีหลัง ใช้ ADD COLUMN IF NOT EXISTS เพื่อให้ฐานข้อมูลเดิมอัปเกรดเองได้
    //   pttypes   = ชื่อสิทธิของทุก VN ในกลุ่ม ถ้าไม่เหมือนกันจะเก็บไว้ทุกสิทธิ
    //   vn_costs  = ค่าใช้จ่ายแยกราย VN ตอนก่อนรวม
    //   total_cost= ค่าใช้จ่ายรวมหลังรวมครบทุก VN แล้ว
    await fsRun(cfg, `ALTER TABLE ${MV_LOG_TABLE}
                        ADD COLUMN IF NOT EXISTS pttypes    text,
                        ADD COLUMN IF NOT EXISTS vn_costs   text,
                        ADD COLUMN IF NOT EXISTS total_cost numeric(16,2)`, []);
    await fsRun(cfg, `CREATE INDEX IF NOT EXISTS ${MV_LOG_TABLE}_vstdate_idx
                        ON ${MV_LOG_TABLE} (vstdate)`, []);
    await fsRun(cfg, `CREATE INDEX IF NOT EXISTS ${MV_LOG_TABLE}_hn_idx
                        ON ${MV_LOG_TABLE} (hn)`, []);
    _mvLogReady = true;
}

async function mvActiveTables(cfg, tables, vns) {
    if (!tables.length || !vns.length) return [];
    const lit = mvLit;
    const parts = tables.map(t =>
        `SELECT '${lit(t.tbl)}' AS tbl, COUNT(*)::int AS n` +
        ` FROM ${mvQ(t.tbl)} WHERE vn = ANY($1::text[])`);
    const rows = await fsRun(cfg, parts.join(' UNION ALL '), [vns]);
    const live = {};
    rows.forEach(r => { if (Number(r.n) > 0) live[String(r.tbl)] = Number(r.n); });
    return tables.filter(t => live[t.tbl] !== undefined)
                 .map(t => Object.assign({}, t, { rows: live[t.tbl] }));
}

// ชื่อตาราง/คอลัมน์มาจาก catalog ของฐานข้อมูลเอง ไม่ได้มาจากผู้ใช้
// แต่ใส่เครื่องหมายคำพูดไว้กันชื่อแปลก ๆ และกัน SQL injection ไว้อีกชั้น
const mvQ = (name) => '"' + String(name).replace(/"/g, '""') + '"';

// ============================================================================
// รวม VN — ขั้นวางแผน: บอกว่าจะย้ายอะไรบ้าง และจะทิ้งแถวไหนบ้าง
// ----------------------------------------------------------------------------
// อ่านอย่างเดียว ไม่เขียนอะไรทั้งสิ้น ใช้แสดงให้ดูก่อนกดยืนยัน
// ============================================================================
app.post('/api/get-merge-vn-plan', async (req, res) => {
    try {
        const cfg = req.body;
        if (cfg.type !== 'postgresql') {
            return res.json({ success: false, error: 'เมนูรวม VN รองรับเฉพาะ PostgreSQL' });
        }
        const groups = Array.isArray(cfg.groups) ? cfg.groups.slice(0, 20) : [];
        if (!groups.length) return res.json({ success: false, error: 'ไม่มีกลุ่มที่เลือก' });

        const tables = await mvTables(cfg);

        // รวบ VN ต้นทางของทุกกลุ่มที่เลือก แล้วถามทีเดียวว่าแตะตารางไหนบ้าง
        const allSources = [];
        const vnByGroup = [];
        for (const g of groups) {
            const v = await mvGroupVns(cfg, g.hn, g.vstdate);
            vnByGroup.push(v);
            v.sources.forEach(x => allSources.push(x));
        }
        const active = await mvActiveTables(cfg, tables, allSources);

        const out = [];
        for (let gi = 0; gi < groups.length; gi++) {
            const g = groups[gi];
            const { target, sources } = vnByGroup[gi];
            const item = { hn: g.hn, vstdate: g.vstdate, target, sources,
                           tables: [], moveRows: 0, dropRows: 0, error: null };
            if (!target || !sources.length) {
                item.error = 'กลุ่มนี้ไม่มี VN ให้รวมแล้ว';
                out.push(item); continue;
            }

            // ---- ovstdiag นับแยก เพราะมีกติกา diagtype ของตัวเอง ----
            const dxMove = await fsRun(cfg,
                `SELECT COUNT(*)::int n FROM ovstdiag WHERE vn = ANY($1::text[])
                   AND icd10 NOT IN (SELECT icd10 FROM ovstdiag WHERE vn = $2)`, [sources, target]);
            const dxDrop = await fsRun(cfg,
                `SELECT COUNT(*)::int n FROM ovstdiag WHERE vn = ANY($1::text[])
                   AND icd10 IN (SELECT icd10 FROM ovstdiag WHERE vn = $2)`, [sources, target]);
            const dxM = Number(dxMove[0].n || 0), dxD = Number(dxDrop[0].n || 0);
            if (dxM || dxD) {
                item.tables.push({ tbl: 'ovstdiag', move: dxM, drop: dxD,
                                   note: 'ของปลายทางเป็น diagtype 1 · ที่ย้ายมาเป็น diagtype 2' });
                item.moveRows += dxM; item.dropRows += dxD;
            }

            // ---- ตารางอื่น (เฉพาะที่มีข้อมูลของกลุ่มที่เลือกเท่านั้น) ----
            // รวบเป็น 2 คำสั่งต่อกลุ่ม (นับแถว / นับแถวที่จะชน) แทนการยิงทีละตาราง
            // ไม่งั้น 20 กลุ่มจะกลายเป็นพันกว่าคำสั่ง ซึ่งช้าจนรอไม่ไหว
            const cntRows = await fsRun(cfg, active.map(t =>
                `SELECT '${mvLit(t.tbl)}' AS tbl, COUNT(*)::int AS n` +
                ` FROM ${mvQ(t.tbl)} WHERE vn = ANY($1::text[])`).join(' UNION ALL '), [sources]);
            const totalBy = {};
            cntRows.forEach(r => { totalBy[String(r.tbl)] = Number(r.n || 0); });

            // นับว่า "จะเหลือกี่แถว" ไม่ใช่นับแค่แถวที่ชนกับปลายทาง
            // เพราะแถวของ VN ต้นทางหลายตัวอาจชนกันเองด้วย (กลุ่มที่มี 3 วิสิตขึ้นไป)
            // นับจำนวนคีย์ที่ไม่ซ้ำ = จำนวนแถวที่จะรอดหลังรวม  ส่วนที่หายคือที่ถูกทิ้ง
            const remainParts = [];
            active.forEach(t => t.uniques.forEach(key => {
                const on = key.length
                    ? key.map(c => `b.${mvQ(c)} IS NOT DISTINCT FROM a.${mvQ(c)}`).join(' AND ')
                    : 'true';
                const keyList = key.length ? key.map(c => `a.${mvQ(c)}`).join(', ') : '1';
                remainParts.push(
                    `SELECT '${mvLit(t.tbl)}' AS tbl, COUNT(*)::int AS n FROM (` +
                    `SELECT ${keyList} FROM ${mvQ(t.tbl)} a WHERE a.vn = ANY($1::text[])` +
                    ` AND NOT EXISTS (SELECT 1 FROM ${mvQ(t.tbl)} b WHERE b.vn = $2 AND ${on})` +
                    ` GROUP BY ${keyList}) z`);
            }));
            const remainBy = {};
            if (remainParts.length) {
                const rr = await fsRun(cfg, remainParts.join(' UNION ALL '), [sources, target]);
                // ตารางหนึ่งอาจมี unique หลายชุด ตัวที่เข้มที่สุดคือตัวที่เหลือน้อยสุด
                rr.forEach(r => {
                    const k = String(r.tbl), n = Number(r.n || 0);
                    if (!(k in remainBy) || n < remainBy[k]) remainBy[k] = n;
                });
            }

            for (const t of active) {
                const total = totalBy[t.tbl] || 0;
                if (!total) continue;
                // ตารางที่ไม่มี unique ที่เกี่ยวกับ vn ย้ายได้ทั้งหมด ไม่มีอะไรถูกทิ้ง
                const remain = (t.tbl in remainBy) ? remainBy[t.tbl] : total;
                const drop = Math.max(0, total - remain);
                item.tables.push({ tbl: t.tbl, move: total - drop, drop: drop,
                                   note: drop ? 'มีแถวของปลายทางอยู่แล้ว แถวที่ชนกันจะถูกทิ้ง' : '' });
                item.moveRows += (total - drop); item.dropRows += drop;
            }
            item.tables.sort((a, b) => (b.move + b.drop) - (a.move + a.drop));
            // บอกไว้ในแผนด้วยว่าจะบันทึกประวัติการยกเลิกให้ VN ต้นทางกี่รายการ
            item.cancelLogged = sources.length;
            item.tables.push({ tbl: 'ovst_cancel', move: 0, drop: 0, insert: sources.length,
                               note: 'บันทึกประวัติยกเลิก "' + MV_CANCEL_REASON +
                                     '" (ผู้ยกเลิก ' + MV_CANCEL_STAFF + ')' });
            out.push(item);
        }
        res.json({ success: true, plans: out });
    } catch (error) {
        console.error('get-merge-vn-plan error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ============================================================================
// รวม VN — ขั้นทำจริง (เขียนฐานข้อมูล ย้อนกลับเองไม่ได้)
// ----------------------------------------------------------------------------
// ทำทีละกลุ่มใน transaction ของตัวเอง กลุ่มไหนพัง rollback เฉพาะกลุ่มนั้น
// ============================================================================
app.post('/api/merge-vn', async (req, res) => {
    const unlock = await fsLockWrites();
    try {
        const cfg = req.body;
        if (cfg.type !== 'postgresql') {
            return res.json({ success: false, error: 'เมนูรวม VN รองรับเฉพาะ PostgreSQL' });
        }
        const groups = Array.isArray(cfg.groups) ? cfg.groups.slice(0, 20) : [];
        if (!groups.length) return res.json({ success: false, error: 'ไม่มีกลุ่มที่เลือก' });

        // ชื่อผู้ที่กดรวม ส่งมาจากหน้าเว็บตามผู้ใช้ที่ล็อกอินอยู่
        const mergedBy = String(cfg.mergedBy || '').trim().slice(0, 100) || '(ไม่ทราบผู้ใช้)';
        await mvEnsureLogTable(cfg);

        const tables = await mvTables(cfg);

        // หาตารางที่ต้องแตะจริงก่อน จะได้ไม่ต้องยิงคำสั่งเปล่า ~195 ตารางต่อกลุ่ม
        const allSources = [];
        for (const g of groups) {
            const v = await mvGroupVns(cfg, g.hn, g.vstdate);
            v.sources.forEach(x => allSources.push(x));
        }
        const active = await mvActiveTables(cfg, tables, allSources);

        const { host, port, database, user, password } = cfg;
        const conn = new PgClient({ host, port: parseInt(port), database, user, password,
                                    connectionTimeoutMillis: 60000 });
        await conn.connect();

        let merged = 0, failed = 0, movedRows = 0, droppedRows = 0, removedVisits = 0, cancelLogged = 0;
        const results = [], errors = [];
        try {
            for (const g of groups) {
                const detail = { hn: g.hn, vstdate: g.vstdate, target: null, sources: [],
                                 moved: 0, dropped: 0, dropDetail: [], error: null };
                try {
                    const r0 = await conn.query(
                        `SELECT o.vn FROM ovst o
                           LEFT JOIN kskdepartment ksk ON ksk.depcode = o.main_dep
                          WHERE o.hn = $1 AND o.vstdate = $2
                            AND ${mvFilterSql('o', cfg.hipdata)}
                          ORDER BY ${mvOrderSql('o', 'ksk')}`,
                        [g.hn, g.vstdate]);
                    const vns = r0.rows.map(x => String(x.vn));
                    if (vns.length < 2) { detail.error = 'กลุ่มนี้ไม่มี VN ให้รวมแล้ว'; failed++; results.push(detail); continue; }
                    const target = vns[0], sources = vns.slice(1);
                    detail.target = target; detail.sources = sources;

                    await conn.query('BEGIN');

                    // ---- เก็บค่าใช้จ่ายและสิทธิของแต่ละ VN ไว้ก่อน ----
                    // ต้องอ่านตอนนี้ เพราะเดี๋ยวแถว opitemrece จะถูกย้ายไปรวมที่ปลายทาง
                    // และวิสิตต้นทางจะถูกลบทิ้ง หลังรวมแล้วจะไม่เหลือข้อมูลให้ดูย้อนหลัง
                    const rc = await conn.query(
                        `SELECT o.vn, COALESCE(pt.name, '(ไม่ระบุสิทธิ)') AS ptname,
                                (SELECT COALESCE(SUM(x.sum_price), 0) FROM opitemrece x
                                  WHERE x.vn = o.vn) AS cost
                           FROM ovst o LEFT JOIN pttype pt ON pt.pttype = o.pttype
                          WHERE o.vn = ANY($1::text[])`, [vns]);
                    const costBy = {}, ptBy = {};
                    rc.rows.forEach(x => {
                        costBy[String(x.vn)] = Number(x.cost || 0);
                        ptBy[String(x.vn)]   = String(x.ptname || '').trim();
                    });
                    const money = (n) => Number(n || 0).toFixed(2);
                    // เรียงตามลำดับการรวม ปลายทางมาก่อนเสมอ
                    const vnCosts = vns.map(v => v + '=' + money(costBy[v])).join(', ');
                    const totalCost = vns.reduce((s, v) => s + (costBy[v] || 0), 0);
                    // สิทธิไม่เหมือนกันระหว่าง VN ให้เก็บไว้ทุกสิทธิ
                    const ptNames = [];
                    vns.forEach(v => {
                        const n = ptBy[v];
                        if (n && ptNames.indexOf(n) < 0) ptNames.push(n);
                    });

                    // ---- ovstdiag ----
                    const dDx = await conn.query(
                        `DELETE FROM ovstdiag WHERE vn = ANY($1::text[])
                           AND icd10 IN (SELECT icd10 FROM ovstdiag WHERE vn = $2)`, [sources, target]);
                    if (dDx.rowCount) detail.dropDetail.push('ovstdiag ' + dDx.rowCount + ' แถว (ICD10 ซ้ำกับปลายทาง)');
                    detail.dropped += dDx.rowCount || 0;
                    await conn.query(`UPDATE ovstdiag SET diagtype = '1' WHERE vn = $1`, [target]);
                    const uDx = await conn.query(
                        `UPDATE ovstdiag SET vn = $1, diagtype = '2' WHERE vn = ANY($2::text[])`,
                        [target, sources]);
                    detail.moved += uDx.rowCount || 0;

                    // ---- ตารางอื่น (เฉพาะที่มีข้อมูลของ VN ต้นทางจริง) ----
                    for (const t of active) {
                        for (const key of t.uniques) {
                            const on = key.length
                                ? key.map(c => `b.${mvQ(c)} IS NOT DISTINCT FROM a.${mvQ(c)}`).join(' AND ')
                                : 'true';
                            // 1) แถวต้นทางที่ชนกับปลายทาง -> ทิ้ง (ของปลายทางชนะ)
                            const d = await conn.query(
                                `DELETE FROM ${mvQ(t.tbl)} a WHERE a.vn = ANY($1::text[]) AND EXISTS (
                                   SELECT 1 FROM ${mvQ(t.tbl)} b WHERE b.vn = $2 AND ${on})`,
                                [sources, target]);
                            if (d.rowCount) {
                                detail.dropped += d.rowCount;
                                detail.dropDetail.push(t.tbl + ' ' + d.rowCount + ' แถว (ปลายทางมีอยู่แล้ว)');
                            }
                            // 2) แถวของ VN ต้นทางที่ชนกันเอง -> เก็บตัวเดียว
                            //    ถ้ามี 3 วิสิตขึ้นไป ต้นทางสองตัวอาจมีแถวคนละแถวในตารางที่
                            //    unique อยู่ที่ vn พอย้ายมาเป็น vn เดียวกันจะชนกันเอง
                            //    เก็บตัวที่อยู่ลำดับต้นที่สุดตามลำดับการรวม (array_position)
                            const d2 = await conn.query(
                                `DELETE FROM ${mvQ(t.tbl)} a USING ${mvQ(t.tbl)} b
                                  WHERE a.vn = ANY($1::text[]) AND b.vn = ANY($1::text[])
                                    AND ${on}
                                    AND array_position($1::text[], b.vn)
                                      < array_position($1::text[], a.vn)`,
                                [sources]);
                            if (d2.rowCount) {
                                detail.dropped += d2.rowCount;
                                detail.dropDetail.push(t.tbl + ' ' + d2.rowCount + ' แถว (วิสิตต้นทางซ้ำกันเอง)');
                            }
                        }
                        const u = await conn.query(
                            `UPDATE ${mvQ(t.tbl)} SET vn = $1 WHERE vn = ANY($2::text[])`, [target, sources]);
                        detail.moved += u.rowCount || 0;
                    }

                    // ---- บันทึกประวัติการยกเลิกก่อนลบวิสิตต้นทาง ----
                    // ovst_cancel มี unique ที่ vn จึงกันไว้ไม่ให้ซ้ำถ้าเคยมีอยู่แล้ว
                    const ic = await conn.query(
                        `INSERT INTO ovst_cancel (ovst_cancel_id, vn, hn, cancel_date, cancel_time,
                                                  cancel_staff, cancel_reason)
                         SELECT get_serialnumber('ovst_cancel_id'), o.vn, o.hn,
                                CURRENT_DATE, CURRENT_TIME, $2, $3
                           FROM ovst o
                          WHERE o.vn = ANY($1::text[])
                            AND NOT EXISTS (SELECT 1 FROM ovst_cancel c WHERE c.vn = o.vn)`,
                        [sources, MV_CANCEL_STAFF, MV_CANCEL_REASON]);
                    detail.cancelLogged = ic.rowCount || 0;
                    cancelLogged += ic.rowCount || 0;

                    // ---- ลบวิสิตต้นทางทิ้ง ----
                    const dv = await conn.query(`DELETE FROM ovst WHERE vn = ANY($1::text[])`, [sources]);
                    removedVisits += dv.rowCount || 0;

                    // ---- เก็บประวัติการรวมไว้ให้งานบัญชีตรวจย้อนหลังได้ ----
                    // อยู่ใน transaction เดียวกับการรวม ถ้ากลุ่มไหน rollback ประวัติก็ไม่ถูกบันทึก
                    // จะได้ไม่มีประวัติของการรวมที่ไม่ได้เกิดขึ้นจริง
                    await conn.query(
                        `INSERT INTO ${MV_LOG_TABLE}
                           (merged_at, merged_by, hn, vstdate, vn_count, target_vn, source_vns,
                            moved_rows, dropped_rows, pttypes, vn_costs, total_cost)
                         VALUES (NOW(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                        [mergedBy, g.hn, g.vstdate, vns.length, target,
                         sources.join(','), detail.moved, detail.dropped,
                         ptNames.join(' / '), vnCosts, totalCost.toFixed(2)]);

                    await conn.query('COMMIT');
                    merged++; movedRows += detail.moved; droppedRows += detail.dropped;
                } catch (e) {
                    try { await conn.query('ROLLBACK'); } catch (e2) { }
                    detail.error = e.message; failed++;
                    errors.push(`HN ${g.hn} ${g.vstdate}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, merged, failed, movedRows, droppedRows, removedVisits, cancelLogged, errors, results });
    } catch (error) {
        console.error('merge-vn error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// รายชื่อสิทธิที่มีในระบบ สำหรับให้เลือกในเมนูรวม VN (อ่านอย่างเดียว)
// นับจำนวนวิสิตในช่วงวันที่ที่ส่งมาด้วย จะได้รู้ว่าสิทธิไหนมีของจริงเท่าไหร่
// ============================================================================
app.post('/api/get-hipdata-list', async (req, res) => {
    try {
        const cfg = req.body;
        const isPg = cfg.type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';
        const { dateFrom, dateTo } = cfg;
        // เอาเฉพาะสิทธิที่มีคนไข้หลาย VN ในวันเดียวกันจริง ๆ ในช่วงวันที่ที่เลือก
        // ไม่ต้องขึ้นทุกสิทธิในระบบ เพราะส่วนใหญ่ไม่เกี่ยวกับงานรวม VN
        // และคืน "ชื่อสิทธิ" มาด้วย ไม่ใช่แค่กลุ่มสิทธิ
        const rows = await fsRun(cfg, `
            SELECT TRIM(o.pttype) AS code,
                   COALESCE(pt.name, '(ไม่ระบุชื่อสิทธิ)') AS name,
                   COALESCE(pt.hipdata_code, '-')          AS hip,
                   COUNT(*) AS n
              FROM ovst o
              LEFT JOIN pttype pt ON pt.pttype = o.pttype
              JOIN (SELECT og.hn, og.vstdate FROM ovst og
                     WHERE og.vstdate BETWEEN ${P(1)} AND ${P(2)}
                       AND ${mvSkipNameSql('og')}
                     GROUP BY og.hn, og.vstdate HAVING COUNT(*) > 1) g
                ON g.hn = o.hn AND g.vstdate = o.vstdate
             WHERE o.vstdate BETWEEN ${P(3)} AND ${P(4)}
               AND ${mvSkipNameSql('o')}
             GROUP BY 1, 2, 3 ORDER BY 4 DESC`,
            [dateFrom || '1900-01-01', dateTo || '2999-12-31',
             dateFrom || '1900-01-01', dateTo || '2999-12-31']);
        res.json({
            success: true,
            defaultSkipHip: MV_DEFAULT_SKIP_HIP,
            items: rows.map(r => ({
                code: String(r.code == null ? '' : r.code).trim(),
                name: String(r.name == null ? '' : r.name).trim(),
                hip: String(r.hip == null ? '-' : r.hip).trim(),
                count: Number(r.n || 0)
            })).filter(x => x.code)
        });
    } catch (error) {
        console.error('get-hipdata-list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ============================================================================
// ประวัติการรวม VN (อ่านอย่างเดียว) — สำหรับส่งให้งานบัญชีตรวจสอบ
// ============================================================================
app.post('/api/get-merge-vn-log', async (req, res) => {
    try {
        const cfg = req.body;
        const isPg = cfg.type === 'postgresql';
        if (!isPg) return res.json({ success: false, error: 'เมนูรวม VN รองรับเฉพาะ PostgreSQL' });
        await mvEnsureLogTable(cfg);

        const { dateFrom, dateTo } = cfg;
        const hn = String(cfg.hn || '').trim();
        const params = [dateFrom || '1900-01-01', dateTo || '2999-12-31'];
        let where = 'vstdate BETWEEN $1 AND $2';
        if (hn) { params.push(hn); where += ` AND hn = $${params.length}`; }

        const rows = await fsRun(cfg, `
            SELECT id, to_char(merged_at, 'YYYY-MM-DD HH24:MI:SS') AS merged_at,
                   merged_by, hn, to_char(vstdate, 'YYYY-MM-DD') AS vstdate,
                   vn_count, target_vn, source_vns,
                   moved_rows, dropped_rows, pttypes, vn_costs, total_cost
              FROM ${MV_LOG_TABLE}
             WHERE ${where}
             ORDER BY vstdate DESC, hn, id DESC
             LIMIT 5000`, params);

        res.json({
            success: true,
            count: rows.length,
            items: rows.map(r => ({
                id: Number(r.id),
                mergedAt: String(r.merged_at || ''),
                mergedBy: String(r.merged_by || ''),
                hn: String(r.hn || ''),
                vstdate: String(r.vstdate || '').slice(0, 10),
                vnCount: Number(r.vn_count || 0),
                targetVn: String(r.target_vn || ''),
                sourceVns: String(r.source_vns || ''),
                movedRows: Number(r.moved_rows || 0),
                droppedRows: Number(r.dropped_rows || 0),
                pttypes: String(r.pttypes == null ? '' : r.pttypes),
                vnCosts: String(r.vn_costs == null ? '' : r.vn_costs),
                totalCost: r.total_cost == null ? null : Number(r.total_cost)
            }))
        });
    } catch (error) {
        console.error('get-merge-vn-log error:', error);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-merge-vn-candidates', async (req, res) => {
    try {
        const cfg = req.body;
        const isPg = cfg.type === 'postgresql';
        const { dateFrom, dateTo } = cfg;
        if (!dateFrom || !dateTo) {
            return res.json({ success: false, error: 'กรุณาเลือกช่วงวันที่' });
        }
        const P = (n) => isPg ? `$${n}` : '?';

        // ---- รายละเอียดรายวิสิตของทุกกลุ่มที่เข้าเงื่อนไข ----
        const sql = `
            SELECT o.hn, o.vstdate, o.vn, o.vsttime, o.an,
                   CONCAT(p.pname, p.fname, ' ', p.lname) AS ptname,
                   ksk.department AS dep,
                   ptt.name        AS pttype_name,
                   (SELECT COUNT(*) FROM ovstdiag  x WHERE x.vn = o.vn) AS n_dx,
                   (SELECT COUNT(*) FROM opitemrece x WHERE x.vn = o.vn) AS n_item
              FROM ovst o
              JOIN (SELECT og.hn, og.vstdate FROM ovst og
                     WHERE og.vstdate BETWEEN ${P(1)} AND ${P(2)}
                       AND ${mvFilterSql('og', cfg.hipdata)}
                     GROUP BY og.hn, og.vstdate HAVING COUNT(*) > 1) g
                ON g.hn = o.hn AND g.vstdate = o.vstdate
              LEFT JOIN patient p        ON p.hn = o.hn
              LEFT JOIN kskdepartment ksk ON ksk.depcode = o.main_dep
              LEFT JOIN pttype ptt        ON ptt.pttype = o.pttype
             WHERE o.vstdate BETWEEN ${P(3)} AND ${P(4)}
               AND ${mvFilterSql('o', cfg.hipdata)}
             ORDER BY o.vstdate, o.vn`;
        const rows = await fsRun(cfg, sql, [dateFrom, dateTo, dateFrom, dateTo]);

        // ---- รหัส ICD10 ที่ซ้ำข้าม VN ภายในกลุ่มเดียวกัน ----
        const dupSql = `
            SELECT o.hn, o.vstdate, od.icd10, COUNT(DISTINCT od.vn) AS n_vn
              FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              JOIN (SELECT og.hn, og.vstdate FROM ovst og
                     WHERE og.vstdate BETWEEN ${P(1)} AND ${P(2)}
                       AND ${mvFilterSql('og', cfg.hipdata)}
                     GROUP BY og.hn, og.vstdate HAVING COUNT(*) > 1) g
                ON g.hn = o.hn AND g.vstdate = o.vstdate
             WHERE o.vstdate BETWEEN ${P(3)} AND ${P(4)}
               AND ${mvFilterSql('o', cfg.hipdata)}
             GROUP BY o.hn, o.vstdate, od.icd10
            HAVING COUNT(DISTINCT od.vn) > 1`;
        const dupRows = await fsRun(cfg, dupSql, [dateFrom, dateTo, dateFrom, dateTo]);

        const key = (hn, d) => String(hn) + '|' + String(d).slice(0, 10);
        const dupBy = {};
        dupRows.forEach(r => {
            const k = key(r.hn || r.HN, r.vstdate || r.VSTDATE);
            (dupBy[k] = dupBy[k] || []).push(String(r.icd10 || r.ICD10 || '').trim());
        });

        const byKey = {};
        const groups = [];
        rows.forEach(r => {
            const hn = String(r.hn == null ? '' : r.hn);
            const vstdate = String(r.vstdate == null ? '' : r.vstdate).slice(0, 10);
            const k = key(hn, vstdate);
            if (!byKey[k]) {
                byKey[k] = {
                    hn, vstdate,
                    ptname: String(r.ptname == null ? '' : r.ptname).trim(),
                    dupIcd10: dupBy[k] || [],
                    vns: []
                };
                groups.push(byKey[k]);
            }
            byKey[k].vns.push({
                vn: String(r.vn == null ? '' : r.vn),
                vsttime: String(r.vsttime == null ? '' : r.vsttime).slice(0, 8),
                an: String(r.an == null ? '' : r.an),
                dep: String(r.dep == null ? '' : r.dep),
                pttype: String(r.pttype_name == null ? '' : r.pttype_name),
                nDx: Number(r.n_dx || 0),
                nItem: Number(r.n_item || 0)
            });
        });
        // ลำดับที่แสดง: เรียงตามวันที่รับบริการ แล้วตามด้วย VN (มาจาก ORDER BY ข้างบน)
        //
        // แต่ "ปลายทาง" ใช้คนละกติกา คือวิสิตที่มารับบริการก่อน (vsttime น้อยสุด)
        // ซึ่งไม่จำเป็นต้องเป็น VN ที่เลขน้อยสุด จึงต้องเรียงในกลุ่มใหม่ด้วย vsttime
        // ก่อนติดธง isFirst ไม่งั้นบนจอจะชี้ปลายทางคนละตัวกับที่ตอนรวมจริงจะใช้
        groups.forEach(g => {
            // เรียงด้วยกติกาเดียวกับตอนรวมจริง: ห้องซักประวัติมาก่อน แล้วค่อยเวลา แล้วค่อยเลข VN
            g.vns.forEach(v => {
                v.isHistoryRoom = String(v.dep || '').indexOf(MV_KEEP_ROOM) >= 0;
            });
            g.vns.sort((a, b) =>
                (a.isHistoryRoom ? 0 : 1) - (b.isHistoryRoom ? 0 : 1)
                || (a.vsttime || '').localeCompare(b.vsttime || '')
                || String(a.vn).localeCompare(String(b.vn)));
            g.vns.forEach((v, i) => { v.isFirst = (i === 0); });
        });

        res.json({
            success: true,
            groups,
            count: groups.length,
            visitCount: rows.length,
            dupGroupCount: groups.filter(g => g.dupIcd10.length).length
        });
    } catch (error) {
        console.error('get-merge-vn-candidates error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ---- ชื่อของรหัส ADP สำหรับแสดงคู่กับรหัสในหน้าเงื่อนไขของแต่ละกองทุน ----
// หน้าเว็บส่งคำที่ 'อาจจะ' เป็นรหัสมาให้ ฝั่งนี้เป็นคนตัดสินว่าตัวไหนมีอยู่จริง
// หน้าเว็บจึงไม่ต้องเดาเอาเองจากรูปแบบตัวอักษร
// ตารางนี้เป็นของโรงพยาบาลแต่ละแห่ง ชื่อจึงตรงกับที่เจ้าหน้าที่เห็นในโปรแกรมหลัก
app.post('/api/get-adp-code-names', async (req, res) => {
    try {
        const cfg = req.body;
        const isPg = cfg.type === 'postgresql';
        const codes = [...new Set((Array.isArray(cfg.codes) ? cfg.codes : [])
            .map(c => String(c || '').trim().toUpperCase())
            .filter(c => c && c.length <= 32))].slice(0, 800);
        if (!codes.length) return res.json({ success: true, names: {}, count: 0 });

        const sql = isPg
            ? `SELECT nhso_adp_code, nhso_adp_code_name FROM nhso_adp_code
                WHERE UPPER(nhso_adp_code) = ANY($1::text[])`
            : `SELECT nhso_adp_code, nhso_adp_code_name FROM nhso_adp_code
                WHERE UPPER(nhso_adp_code) IN (${codes.map(() => '?').join(',')})`;
        const rows = await fsRun(cfg, sql, isPg ? [codes] : codes);

        const names = {};
        rows.forEach(r => {
            const code = String(r.nhso_adp_code || r.NHSO_ADP_CODE || '').trim();
            const name = String(r.nhso_adp_code_name || r.NHSO_ADP_CODE_NAME || '').trim();
            if (code) names[code.toUpperCase()] = name;
        });
        res.json({ success: true, names, count: Object.keys(names).length });
    } catch (error) {
        console.error('get-adp-code-names error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ---- หาว่า emtype เก็บอยู่ตารางไหน (แต่ละรุ่นไม่เหมือนกัน) ----
// คืน { table } ที่มีทั้งคอลัมน์ emtype และ vn หรือ null ถ้าไม่เจอ
async function fsFindEmtypeSource(cfg) {
    const isPg = cfg.type === 'postgresql';
    const sql = isPg
        ? `SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema NOT IN ('pg_catalog','information_schema')
             AND column_name IN ('emtype','vn')`
        : `SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = ? AND column_name IN ('emtype','vn')`;
    const rows = await fsRun(cfg, sql, isPg ? [] : [cfg.database]);

    const tables = {};
    rows.forEach(r => {
        const t = String(r.table_name || r.TABLE_NAME).toLowerCase();
        const c = String(r.column_name || r.COLUMN_NAME).toLowerCase();
        (tables[t] = tables[t] || []).push(c);
    });
    const hits = Object.keys(tables).filter(t => tables[t].includes('emtype') && tables[t].includes('vn'));
    // เดาลำดับความน่าจะเป็น: ตารางอุบัติเหตุ/ER มาก่อน
    const preferred = ['ovst_accident', 'er_regist', 'er_pt_type', 'ovstaccident'];
    const pick = preferred.find(t => hits.includes(t)) || hits[0] || null;
    return { table: pick, candidates: hits };
}

// ----------------------------------------------------------------------------
// กองทุน ER คุณภาพ — กรองก่อน แล้วไล่ตรวจตามลำดับ
//   กรอง   : ห้องตรวจที่เลือก + ช่วงเวลา (วันทำการ / วันหยุด) + สิทธิ UCS,WEL
//   ลำดับ 1 : ความเร่งด่วน pt_priority.hos_guid = 4 หรือ 5          -> ตัวกรอง
//   ลำดับ 2 : visit_pttype.hospmain = opdconfig.hospitalcode
//             หรืออยู่ใน hospcode จังหวัดเดียวกันที่ hospital_type_id 5/6/7
//             หรืออยู่ในรายชื่อ รพ. MOU ที่ตั้งค่าไว้               -> ตัวกรอง
//   ลำดับ 3 : ต้องมี ADP ER-EXT   ถ้าไม่มี Tools เติมให้ได้          -> ผลตรวจ
//   ลำดับ 4 : ต้องไม่มี ADP WALKIN ถ้ามี Tools ลบให้ได้              -> ผลตรวจ
// emtype / UCAE เป็นฟิลด์ที่จะออกแฟ้ม AER จึงแสดงเป็นคอลัมน์ ไม่ใช่เงื่อนไขกรอง
// ----------------------------------------------------------------------------
app.post('/api/get-feeschedule-er-quality', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, departments } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        if (!departments || !departments.length) {
            return res.json({ success: false, error: 'กรุณาเลือกห้องตรวจอย่างน้อย 1 ห้อง' });
        }

        const t = (v, dflt) => {
            const s = String(v || dflt).trim();
            return /^\d{2}:\d{2}$/.test(s) ? s + ':00' : (/^\d{2}:\d{2}:\d{2}$/.test(s) ? s : dflt + ':00');
        };
        const wdFrom = t(cfg.weekdayFrom, '00:00'), wdTo = t(cfg.weekdayTo, '23:59');
        const hdFrom = t(cfg.holidayFrom, '00:00'), hdTo = t(cfg.holidayTo, '23:59');

        // ช่วงเวลานอกเวลาราชการมักคร่อมเที่ยงคืน BETWEEN จะได้ผลว่าง ต้องแตกเป็น >= OR <=
        const timeCond = (col, from, to) => (from <= to)
            ? `${col} BETWEEN '${from}' AND '${to}'`
            : `(${col} >= '${from}' OR ${col} <= '${to}')`;

        const depList = departments.map(d => `'${String(d).replace(/'/g, "''")}'`).join(',');
        const mou = readErSettings().mouHospcodes;
        const mouCond = mou.length ? ` OR vp2.hospmain IN (${mou.map(h => `'${h}'`).join(',')})` : '';

        const isHoliday = `EXISTS (SELECT 1 FROM holiday h WHERE h.holiday_date = ov.vstdate)`;
        const isWeekday = isPg
            ? `EXTRACT(DOW FROM ov.vstdate) BETWEEN 1 AND 5`
            : `DAYOFWEEK(ov.vstdate) BETWEEN 2 AND 6`;
        const dayTypeExpr = `CASE WHEN ${isWeekday} AND NOT ${isHoliday} THEN 'วันทำการ (จ.-ศ.)' ELSE 'วันหยุด/นักขัตฤกษ์' END`;

        const yn = (cond) => `CASE WHEN ${cond} THEN 'Y' ELSE 'N' END`;
        const hasErExt = `EXISTS (SELECT 1 FROM opitemrece oe JOIN nondrugitems ne ON ne.icode = oe.icode
                                  WHERE oe.vn = ov.vn AND ne.nhso_adp_code = 'ER-EXT')`;
        const hasWalkin = `EXISTS (SELECT 1 FROM opitemrece ow JOIN nondrugitems nw ON nw.icode = ow.icode
                                   WHERE ow.vn = ov.vn AND nw.nhso_adp_code = 'WALKIN')`;
        // มะเร็ง C00-C97 / D00-D09 / D37-D48 — แสดงเป็นข้อมูลประกอบ ไม่ได้ใช้กรอง
        const hasCancer = `EXISTS (
                SELECT 1 FROM ovstdiag dc
                WHERE dc.vn = ov.vn AND (
                    (LEFT(dc.icd10,1) = 'C' AND SUBSTRING(dc.icd10,2,2) BETWEEN '00' AND '97')
                    OR (LEFT(dc.icd10,1) = 'D' AND SUBSTRING(dc.icd10,2,2) BETWEEN '00' AND '09')
                    OR (LEFT(dc.icd10,1) = 'D' AND SUBSTRING(dc.icd10,2,2) BETWEEN '37' AND '48')
                ))`;

        const em = await fsFindEmtypeSource(cfg);
        const emtypeExpr = em.table
            ? `COALESCE(NULLIF((SELECT em.emtype FROM ${em.table} em WHERE em.vn = ov.vn LIMIT 1), ''), '3')`
            : `'3'`;

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ${dayTypeExpr}                            AS "ประเภทวัน",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                ov.main_dep                               AS "รหัสห้องตรวจ",
                ksk.department                            AS "ห้องตรวจ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                vp.hospmain                               AS "hospmain",
                pp.hos_guid                               AS "ความเร่งด่วน",
                ${emtypeExpr}                             AS "emtype (AER)",
                'N'                                       AS "UCAE (AER)",
                ${yn(hasErExt)}                           AS "f_erext",
                ${yn(hasWalkin)}                          AS "f_walkin",
                ${yn(hasCancer)}                          AS "f_cancer",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            LEFT  JOIN kskdepartment ksk ON ksk.depcode = ov.main_dep
            LEFT  JOIN visit_pttype vp ON vp.vn = ov.vn
            LEFT  JOIN pt_priority pp ON pp.id = ov.pt_priority
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                AND ov.main_dep IN (${depList})
                AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL'))
                AND (
                    ( ${isWeekday} AND NOT ${isHoliday} AND ${timeCond('ov.vsttime', wdFrom, wdTo)} )
                    OR
                    ( ( NOT (${isWeekday}) OR ${isHoliday} ) AND ${timeCond('ov.vsttime', hdFrom, hdTo)} )
                )
                -- ลำดับ 1
                AND EXISTS (
                    SELECT 1 FROM pt_priority pp2
                    WHERE pp2.id = ov.pt_priority AND pp2.hos_guid IN ('4','5')
                )
                -- ลำดับ 2
                AND EXISTS (
                    SELECT 1 FROM visit_pttype vp2
                    WHERE vp2.vn = ov.vn AND (
                        vp2.hospmain = (SELECT oc.hospitalcode FROM opdconfig oc LIMIT 1)
                        OR vp2.hospmain IN (
                            SELECT hc.hospcode FROM hospcode hc
                            WHERE hc.chwpart = (
                                SELECT hc2.chwpart FROM hospcode hc2
                                WHERE hc2.hospcode = (SELECT oc2.hospitalcode FROM opdconfig oc2 LIMIT 1)
                                LIMIT 1
                            )
                            AND hc.hospital_type_id IN ('5','6','7')
                        )
                        ${mouCond}
                    )
                )
                -- ตัดผู้ป่วยมะเร็งออก (C00-C97, D00-D09, D37-D48)
                AND NOT ${hasCancer}
            ORDER BY ov.vstdate, ov.vsttime, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));

        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';
        const rows = raw.map(r => {
            const noErExt = !Y(r.f_erext);
            const hasWk = Y(r.f_walkin);
            const problems = [];
            if (noErExt) problems.push('ไม่มี ADP ER-EXT');
            if (hasWk) problems.push('ต้องตัด ADP WALKIN');

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'ประเภทวัน': r['ประเภทวัน'],
                'HN': r['HN'], 'VN': r['VN'],
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'รหัสห้องตรวจ': r['รหัสห้องตรวจ'],
                'ห้องตรวจ': r['ห้องตรวจ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code'],
                'hospmain': r['hospmain'],
                'ความเร่งด่วน': r['ความเร่งด่วน'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': noErExt ? 'Y' : 'N',
                'ต้องตัด': hasWk ? 'Y' : 'N',
                'emtype (AER)': r['emtype (AER)'],
                'UCAE (AER)': r['UCAE (AER)'],
                'มีวินิจฉัยมะเร็ง': Y(r.f_cancer) ? 'มี' : '-',
                'ICD10 ในวิสิต': r['ICD10 ในวิสิต'],
                'ADP code ทั้งหมดในวิสิต': r['ADP code ทั้งหมดในวิสิต']
            };
            return o;
        });

        const needFix = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            emtypeSource: em.table ? (em.table + '.emtype') : 'ไม่พบในฐานข้อมูล — ออกเป็น 3 ทุกแถว',
            mouCount: mou.length
        });
    } catch (error) {
        console.error('feeschedule-er-quality error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุน OP Anywhere ในจังหวัด (นอก CUPs)
// ----------------------------------------------------------------------------
//   1. คนไทยเท่านั้น patient.nationality = '99'
//   2. สิทธิ pttype.hipdata_code IN ('UCS','WEL')
//   3. hospmain หรือ hospsub ของสิทธิ อยู่จังหวัดเดียวกับ รพ. ที่รับบริการ
//      (เทียบ hospcode.chwpart กับ chwpart ของ opdconfig.hospitalcode)
//   4. ความเร่งด่วน: pt_priority.hos_guid IN ('1','2','3','4')
//   5. ต้องมี ADP 'WALKIN' ที่ nhso_adp_type_id = '5'
//   6. ต้องไม่มี Project code อื่นที่ ADP type = 5 — "ถ้ามีให้ Tools ลบออก"
//      จึงไม่กรองทิ้ง แต่ติดธงไว้ให้เลือกลบ เหมือนกองทุนส่งยาทางไปรษณีย์
// ============================================================================
app.post('/api/get-feeschedule-opa-in-province', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, pttypes } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        // จังหวัดของ รพ. ตัวเอง
        const ourChw = `(SELECT hc2.chwpart FROM hospcode hc2
                         WHERE hc2.hospcode = (SELECT oc2.hospitalcode FROM opdconfig oc2 LIMIT 1) LIMIT 1)`;
        const inProvince = `(SELECT hc.hospcode FROM hospcode hc WHERE hc.chwpart = ${ourChw})`;

        // Project code ที่ ADP type = 5 แต่ไม่ใช่ WALKIN
        const otherType5 = `
                    SELECT 1 FROM opitemrece ox
                    JOIN nondrugitems nx ON nx.icode = ox.icode
                    WHERE ox.vn = ov.vn
                      AND nx.nhso_adp_type_id = '5'
                      AND (nx.nhso_adp_code IS NULL OR nx.nhso_adp_code <> 'WALKIN')`;

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const walkinItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = 'WALKIN' AND n3.nhso_adp_type_id = '5'`);
        const otherType5Agg = fsAgg(isPg, 'n5.nhso_adp_code', `FROM opitemrece o5 JOIN nondrugitems n5 ON n5.icode = o5.icode WHERE o5.vn = ov.vn AND n5.nhso_adp_type_id = '5' AND (n5.nhso_adp_code IS NULL OR n5.nhso_adp_code <> 'WALKIN')`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        // กรองตามสิทธิที่เลือกจากแผงตั้งค่า ถ้าไม่ได้เลือกใช้ค่าเริ่มต้น UCS/WEL
        const pttypeCond = (pttypes && pttypes.length)
            ? `AND ov.pttype IN (${pttypes.map(x => `'${String(x).replace(/'/g, "''")}'`).join(',')})`
            : `AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL'))`;

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                vp.hospmain                               AS "hospmain",
                vp.hospsub                                AS "hospsub",
                pp.hos_guid                               AS "ความเร่งด่วน",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${walkinItemAgg}                          AS "รายการ WALKIN (type 5)",
                ${otherType5Agg}                          AS "f_type5_codes",
                CASE WHEN EXISTS (${otherType5}) THEN 'Y' ELSE 'N' END AS "f_type5",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            LEFT  JOIN visit_pttype vp ON vp.vn = ov.vn
            LEFT  JOIN pt_priority pp ON pp.id = ov.pt_priority
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                AND pt.nationality = '99'
                ${pttypeCond}
                -- hospmain หรือ hospsub อยู่ในจังหวัดเดียวกับ รพ. ที่รับบริการ
                AND EXISTS (
                    SELECT 1 FROM visit_pttype vp2
                    WHERE vp2.vn = ov.vn
                      AND ( vp2.hospmain IN ${inProvince} OR vp2.hospsub IN ${inProvince} )
                )
                -- ความเร่งด่วน
                AND EXISTS (
                    SELECT 1 FROM pt_priority pp2
                    WHERE pp2.id = ov.pt_priority AND pp2.hos_guid IN ('1','2','3','4')
                )
                -- ต้องมี WALKIN ที่ ADP type = 5
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = 'WALKIN' AND n.nhso_adp_type_id = '5'
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const all = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y5 = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        // ลำดับสุดท้าย — มี Project code ที่ ADP type = 5 นอกจาก WALKIN
        // ให้ตัดวิสิตนั้นออกจากกองทุน (ไม่แตะฐานข้อมูล แค่ไม่นับเข้ากองทุน)
        const dropped = all.filter(r => Y5(r['f_type5']));
        const excludedCodes = [];
        dropped.forEach(r => String(r['f_type5_codes'] || '').split(',').forEach(c => {
            const t = c.trim();
            if (t && excludedCodes.indexOf(t) === -1) excludedCodes.push(t);
        }));

        const rows = all.filter(r => !Y5(r['f_type5'])).map(r => {
            const o = Object.assign({}, r);
            delete o['f_type5'];
            delete o['f_type5_codes'];
            return o;
        });

        res.json({
            success: true, data: rows, count: rows.length,
            needCut: 0, cuttable: false,
            excluded: dropped.length,
            excludedCodes: excludedCodes.slice(0, 20)
        });
    } catch (error) {
        console.error('feeschedule-opa-in-province error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ลบรายการ Project code ที่ ADP type = 5 ซึ่งไม่ใช่ WALKIN ออกจาก opitemrece
app.post('/api/delete-feeschedule-adp-type5-items', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const SUB = `SELECT icode FROM nondrugitems
                     WHERE nhso_adp_type_id = '5'
                       AND (nhso_adp_code IS NULL OR nhso_adp_code <> 'WALKIN')`;
        let deleted = 0, removedRows = 0, failed = 0;
        const errors = [];

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    const r = await client.query(`DELETE FROM opitemrece WHERE vn = $1 AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.rowCount || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    const [r] = await connection.execute(`DELETE FROM opitemrece WHERE vn = ? AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.affectedRows || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }

        res.json({ success: true, deleted, removedRows, failed, errors });
    } catch (error) {
        console.error('delete-feeschedule-adp-type5-items error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุน OP Anywhere ต่างจังหวัด
// ----------------------------------------------------------------------------
//   1. คนไทยเท่านั้น patient.nationality = '99'
//   2. สิทธิ pttype.hipdata_code IN ('UCS','WEL')
//   3. hospmain/hospsub ของสิทธิ ไม่ได้อยู่จังหวัดเดียวกับ รพ. ที่รับบริการ
//      เขียนเป็น NOT EXISTS ของเงื่อนไขเมนู "ในจังหวัด" ตรง ๆ สองเมนูจึงไม่ทับกัน
//      (ถ้าใช้ hospmain นอกจังหวัด OR hospsub นอกจังหวัด วิสิตเดียวอาจโผล่ทั้งสองเมนู)
//   4. ต้องมี ADP 'WALKIN' ที่ nhso_adp_type_id = '5'
//   5. ต้องไม่มี Project code อื่นที่ ADP type = 5 — "ถ้ามีให้ Tools ลบออก"
// ============================================================================
app.post('/api/get-feeschedule-opa-out-province', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        const ourChw = `(SELECT hc2.chwpart FROM hospcode hc2
                         WHERE hc2.hospcode = (SELECT oc2.hospitalcode FROM opdconfig oc2 LIMIT 1) LIMIT 1)`;
        const inProvince = `(SELECT hc.hospcode FROM hospcode hc WHERE hc.chwpart = ${ourChw})`;

        const otherType5 = `
                    SELECT 1 FROM opitemrece ox
                    JOIN nondrugitems nx ON nx.icode = ox.icode
                    WHERE ox.vn = ov.vn
                      AND nx.nhso_adp_type_id = '5'
                      AND (nx.nhso_adp_code IS NULL OR nx.nhso_adp_code <> 'WALKIN')`;

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const walkinItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = 'WALKIN' AND n3.nhso_adp_type_id = '5'`);
        const otherType5Agg = fsAgg(isPg, 'n5.nhso_adp_code', `FROM opitemrece o5 JOIN nondrugitems n5 ON n5.icode = o5.icode WHERE o5.vn = ov.vn AND n5.nhso_adp_type_id = '5' AND (n5.nhso_adp_code IS NULL OR n5.nhso_adp_code <> 'WALKIN')`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                vp.hospmain                               AS "hospmain",
                (SELECT hcm.chwpart FROM hospcode hcm WHERE hcm.hospcode = vp.hospmain LIMIT 1) AS "จังหวัด hospmain",
                vp.hospsub                                AS "hospsub",
                (SELECT hcs.chwpart FROM hospcode hcs WHERE hcs.hospcode = vp.hospsub LIMIT 1)  AS "จังหวัด hospsub",
                ${ourChw}                                 AS "จังหวัด รพ. เรา",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${walkinItemAgg}                          AS "รายการ WALKIN (type 5)",
                ${otherType5Agg}                          AS "f_type5_codes",
                CASE WHEN EXISTS (${otherType5}) THEN 'Y' ELSE 'N' END AS "f_type5",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            LEFT  JOIN visit_pttype vp ON vp.vn = ov.vn
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                AND pt.nationality = '99'
                AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL'))
                -- ต้องมีข้อมูลสิทธิของ visit ก่อน
                AND EXISTS (SELECT 1 FROM visit_pttype vpx WHERE vpx.vn = ov.vn)
                -- และต้องไม่มี hospmain/hospsub ที่อยู่ในจังหวัดเดียวกับ รพ. เรา
                AND NOT EXISTS (
                    SELECT 1 FROM visit_pttype vp3
                    WHERE vp3.vn = ov.vn
                      AND ( vp3.hospmain IN ${inProvince} OR vp3.hospsub IN ${inProvince} )
                )
                -- ต้องมี WALKIN ที่ ADP type = 5
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = 'WALKIN' AND n.nhso_adp_type_id = '5'
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const all = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y5 = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        // ลำดับสุดท้าย — มี Project code ที่ ADP type = 5 นอกจาก WALKIN
        // ให้ตัดวิสิตนั้นออกจากกองทุน (ไม่แตะฐานข้อมูล แค่ไม่นับเข้ากองทุน)
        const dropped = all.filter(r => Y5(r['f_type5']));
        const excludedCodes = [];
        dropped.forEach(r => String(r['f_type5_codes'] || '').split(',').forEach(c => {
            const t = c.trim();
            if (t && excludedCodes.indexOf(t) === -1) excludedCodes.push(t);
        }));

        const rows = all.filter(r => !Y5(r['f_type5'])).map(r => {
            const o = Object.assign({}, r);
            delete o['f_type5'];
            delete o['f_type5_codes'];
            return o;
        });

        res.json({
            success: true, data: rows, count: rows.length,
            needCut: 0, cuttable: false,
            excluded: dropped.length,
            excludedCodes: excludedCodes.slice(0, 20)
        });
    } catch (error) {
        console.error('feeschedule-opa-out-province error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุน DM REMISSION
// ----------------------------------------------------------------------------
// ตรวจสอบตามลำดับ
//   ลำดับที่ 1  ต้องมีค่าใช้จ่าย ADP Code = 32401
//   ลำดับที่ 2  ต้องมีวินิจฉัย ICD10 ในช่วง E110 - E119 (อันใดอันหนึ่ง)
//   ลำดับที่ 3  สิทธิ pttype.hipdata_code IN ('UCS','WEL')
//
// ลำดับ 1-3 เป็นเงื่อนไขคัดกรอง ไม่เข้าเงื่อนไขจะไม่ถูกดึงมา
// วิสิตที่เข้าเงื่อนไขครบถือว่าสมบูรณ์ ไม่มีผลตรวจเพิ่มเติม
//
// หมายเหตุ: เดิมมีลำดับที่ 4 ตรวจผล LAB (LABRESULT ต้องมีค่า และ LABTEST = 05)
//           ตัดออกตามที่ผู้ใช้แจ้งเมื่อ 3 พ.ย. 2569
//           คอลัมน์ข้อมูล LAB ยังแสดงไว้ให้ดูประกอบ แต่ไม่ได้ใช้ตัดสินสถานะแล้ว
// ============================================================================
const DM_ADP     = '32401';

app.post('/api/get-feeschedule-dm-remission', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        // E110 - E119 : รองรับกรณีรหัสยาวกว่า 4 ตัวด้วย
        const dmIcd = `(LEFT(dm.icd10,3) = 'E11' AND SUBSTRING(dm.icd10,4,1) BETWEEN '0' AND '9')`;


        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn AND LEFT(d2.icd10,3) = 'E11'`);
        const adpItemAgg = fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code = '${DM_ADP}'`);
        const labResultAgg = fsAgg(isPg, 'lo3.lab_order_result', `
                    FROM lab_head lh3
                    JOIN lab_order lo3  ON lo3.lab_order_number = lh3.lab_order_number
                    JOIN lab_items li3  ON li3.lab_items_code = lo3.lab_items_code
                    JOIN nondrugitems nl3 ON nl3.icode = li3.icode AND nl3.nhso_adp_code = '${DM_ADP}'
                    WHERE lh3.vn = ov.vn AND lo3.lab_order_result IS NOT NULL AND lo3.lab_order_result <> ''`);
        const labNameAgg = fsAgg(isPg, 'li4.lab_items_name', `
                    FROM lab_head lh4
                    JOIN lab_order lo4  ON lo4.lab_order_number = lh4.lab_order_number
                    JOIN lab_items li4  ON li4.lab_items_code = lo4.lab_items_code
                    JOIN nondrugitems nl4 ON nl4.icode = li4.icode AND nl4.nhso_adp_code = '${DM_ADP}'
                    WHERE lh4.vn = ov.vn`);
        const labTestAgg = fsAgg(isPg, 'sl5.sys_lab_code_id', `
                    FROM lab_head lh5
                    JOIN lab_order lo5  ON lo5.lab_order_number = lh5.lab_order_number
                    JOIN lab_items li5  ON li5.lab_items_code = lo5.lab_items_code
                    JOIN nondrugitems nl5 ON nl5.icode = li5.icode AND nl5.nhso_adp_code = '${DM_ADP}'
                    JOIN sys_lab_link sl5 ON sl5.lab_items_code = li5.lab_items_code
                    WHERE lh5.vn = ov.vn`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${dxAgg}                                  AS "ICD10 E11x ที่พบ",
                ${adpItemAgg}                             AS "รายการ ADP ${DM_ADP}",
                ${labNameAgg}                             AS "Item Lab ที่ผูกกับ ADP ${DM_ADP}",
                ${labTestAgg}                             AS "LABTEST (sys_lab_code_id)",
                ${labResultAgg}                           AS "LABRESULT",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 ต้องมีค่าใช้จ่าย ADP 32401
                AND EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code = '${DM_ADP}'
                )
                -- ลำดับที่ 2 ต้องมี ICD10 E110 - E119
                AND EXISTS (
                    SELECT 1 FROM ovstdiag dm WHERE dm.vn = ov.vn AND ${dmIcd}
                )
                -- ลำดับที่ 3 สิทธิ UCS / WEL
                AND ov.pttype IN (SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL'))
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            // ตัดเงื่อนไขผล LAB ออกแล้ว วิสิตที่ผ่านลำดับ 1-3 ถือว่าสมบูรณ์ทั้งหมด
            const ok = true;
            const problem = '-';

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': ok ? 'สมบูรณ์' : 'ไม่สมบูรณ์',
                'สิ่งที่ต้องแก้': problem,
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code']
            };
            o['_bad'] = [];
            o['ICD10 E11x ที่พบ'] = r['ICD10 E11x ที่พบ'];
            o['รายการ ADP ' + DM_ADP] = r['รายการ ADP ' + DM_ADP];
            o['Item Lab ที่ผูกกับ ADP ' + DM_ADP] = r['Item Lab ที่ผูกกับ ADP ' + DM_ADP];
            o['LABTEST (sys_lab_code_id)'] = r['LABTEST (sys_lab_code_id)'];
            o['LABRESULT'] = r['LABRESULT'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            return o;
        });

        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        res.json({ success: true, data: rows, count: rows.length, incomplete });
    } catch (error) {
        console.error('feeschedule-dm-remission error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// Fee Schedule — กองทุนคัดกรองที่ใช้โครงเงื่อนไขเดียวกัน
// ----------------------------------------------------------------------------
// กองทุนกลุ่มนี้มีรูปแบบเหมือนกันหมด จึงใช้เครื่องยนต์ตัวเดียว แล้วแยกด้วย sub
//   ลำดับ 1  ต้องมีค่าใช้จ่าย ADP ของกองทุนนั้น (มีตัวใดตัวหนึ่งก็ผ่าน)
//   ลำดับ 2  ต้องเป็นคนไทย patient.nationality = '99'
//   ลำดับ 3  ต้องอยู่ในช่วงอายุที่กำหนด (คิด ณ วันรับบริการ)
//   ลำดับ 4  สิทธิ UC / ข้าราชการ / ประกันสังคม (UCS, WEL, OFC, SSS)
//   ลำดับ 5 เป็นต้นไป  ตรวจวินิจฉัย / ICD9 / ICD10TM ตามที่กองทุนนั้นกำหนด
//                     เงื่อนไขที่ใส่ whenAdp ไว้ จะตรวจเฉพาะวิสิตที่มี ADP นั้นจริง
//   ลำดับสุดท้าย  ต้องไม่มี ADP WALKIN / ER-EXT
//
// ลำดับ 1-4 เป็นเงื่อนไขคัดกรอง ไม่เข้าเงื่อนไขจะไม่ถูกดึงมา
// ลำดับ 5 เป็นต้นไปเป็นผลตรวจ ติดธงไว้ให้ Tools จัดการ
//
// หมายเหตุเรื่อง ICD9: ตามที่โค้ดเดิมของโปรแกรมนี้ใช้อยู่
//   - ตอนอ่าน  ดูทั้ง doctor_operation.icd9 และ ovstdiag.icd10
//   - ตอนเขียน ลง ovstdiag.icd10 (ที่เดียวกับวินิจฉัย)
// ============================================================================
const SIMPLE_PTTYPE  = ['UCS', 'WEL', 'OFC', 'SSS'];
const SIMPLE_BAD_ADP = ['WALKIN', 'ER-EXT'];

// ขยายช่วงรหัสท้ายตัวเลข เช่น fsCodeRange('C50',0,9) -> C500..C509
function fsCodeRange(prefix, from, to) {
    const out = [];
    for (let i = from; i <= to; i++) out.push(prefix + i);
    return out;
}

// ขยายช่วงรหัสที่เป็นตัวเลขล้วน เช่น fsNumRange(80008,80014) -> '80008'..'80014'
function fsNumRange(from, to) {
    const out = [];
    for (let i = from; i <= to; i++) out.push(String(i));
    return out;
}

// กลุ่มโรคเรื้อรัง NCDs ที่กองทุน Telemedicine และ Out Lab ใช้คัดคนไข้
//   เบาหวาน E110-E149 · ความดัน I10/I100-I159 · หลอดเลือดสมอง I600-I698
//   หอบหืด J430-J439 · ถุงลมโป่งพอง J440-J449
const NCD_DX_CODES = []
    .concat(fsNumRange(110, 149).map(n => 'E' + n))
    .concat(['I10'], fsNumRange(100, 159).map(n => 'I' + n))
    .concat(fsNumRange(600, 698).map(n => 'I' + n))
    .concat(fsNumRange(430, 449).map(n => 'J' + n));

// ต้องมีวินิจฉัยในกลุ่ม NCDs อย่างน้อยหนึ่งตัว
function ncdDxWhere(q) {
    return `EXISTS (SELECT 1 FROM ovstdiag dn WHERE dn.vn = ov.vn AND dn.icd10 IN (${q(NCD_DX_CODES)}))`;
}

const SIMPLE_FUNDS = {
    'ca-oral': {
        name: 'คัดกรองรอยโรคเสี่ยงมะเร็งช่องปาก',
        adp: ['90004'], ageMin: 40, ageMax: null,
        checks: [
            { kind: 'icd10', codes: ['Z128'], label: 'วินิจฉัย Z128' },
            { kind: 'icd9', codes: ['2721', '2722', '2723', '2724'], pick: true,
              label: 'ICD9 2721/2722/2723/2724 (อย่างใดอย่างหนึ่ง)' },
            { kind: 'icd9', codes: ['2729'], label: 'ICD9 2729' }
        ]
    },
    'fluoride-risk': {
        name: 'เคลือบฟลูออไรด์ (กลุ่มเสี่ยง)',
        adp: ['15001'], ageMin: 25, ageMax: 59,
        checks: [
            { kind: 'icd10', codes: ['K020', 'K0600', 'K0601', 'K0609', 'K117', 'Z298'], pick: true,
              label: 'วินิจฉัย K020/K0600/K0601/K0609/K117/Z298 (อย่างใดอย่างหนึ่ง)' },
            { kind: 'icd9', codes: ['2729'], label: 'ICD9 2729' },
            // ICD10TM มาจากการลงหัตถการทันตกรรม Tools เพิ่มให้ไม่ได้ แจ้งอย่างเดียว
            { kind: 'icd10tm', codes: ['2387021'], fixable: false, label: 'ICD10TM 2387021' }
        ]
    },
    'cbc-anemia': {
        name: 'คัดกรองโลหิตจางจากการขาดธาตุเหล็ก (CBC)',
        adp: ['13001'], ageMin: 13, ageMax: 45,
        checks: [{ kind: 'icd10', codes: ['Z138'], label: 'วินิจฉัย Z138' }]
    },
    'dm-screen-12003': {
        name: 'คัดกรองเบาหวาน (ADP 12003)',
        adp: ['12003'], ageMin: 35, ageMax: 59,
        checks: [{ kind: 'icd10', codes: ['Z131'], label: 'วินิจฉัย Z131' }]
    },
    'dm-screen-12004': {
        name: 'คัดกรองเบาหวาน (ADP 12004)',
        adp: ['12004'], ageMin: 45, ageMax: 70,
        checks: [{ kind: 'icd10', codes: ['Z136'], label: 'วินิจฉัย Z136' }]
    },
    'brca': {
        name: 'ตรวจยีน BRCA1 BRCA2',
        adp: ['90001', '37550', '90002'], ageMin: 18, ageMax: null,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('C50', 0, 9).concat(['D050', 'D051', 'D057', 'D059']), pick: true,
              label: 'วินิจฉัย C500-C509 / D050 / D051 / D057 / D059 (อันใดอันหนึ่ง)' },
            { kind: 'icd10', codes: ['Z123'], label: 'วินิจฉัย Z123' }
        ]
    },
    'child-glasses': {
        name: 'แว่นตาเด็กที่มีสายตาผิดปกติ',
        adp: ['2206', '2207'], ageMin: 6, ageMax: 12,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('H52', 0, 7), pick: true,
              label: 'วินิจฉัย H520-H527 (อันใดอันหนึ่ง)' },
            { kind: 'icd9', codes: ['9531'], label: 'ICD9 9531' }
        ]
    },

    // ---- กลุ่มสิทธิ UCS/WEL เท่านั้น และไม่จำกัดอายุ ----
    'lithotripsy': {
        name: 'สลายนิ่วในระบบทางเดินปัสสาวะ',
        adp: ['9851'], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: ['N200', 'N201', 'N202'], pick: true,
              label: 'วินิจฉัย N200/N201/N202 (อันใดอันหนึ่ง)' },
            { kind: 'icd9', codes: ['9851'], label: 'ICD9 9851' }
        ]
    },
    'gdm': {
        name: 'เบาหวานขณะตั้งครรภ์ (GDM)',
        adp: fsNumRange(80008, 80014), pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: ['O244', 'O249'], pick: true,
              label: 'วินิจฉัย O244/O249 (อันใดอันหนึ่ง)' }
        ]
    },
    'pdm': {
        name: 'เบาหวานก่อนการตั้งครรภ์ (PDM)',
        adp: ['80015'].concat(fsNumRange(80032, 80040)), pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: ['O240', 'O241', 'O242', 'O243'], pick: true,
              label: 'วินิจฉัย O240/O241/O242/O243 (อันใดอันหนึ่ง)' }
        ]
    },
    't1dm': {
        name: 'เบาหวานอายุรกรรม เด็ก/ผู้ใหญ่ (T1DM)',
        adp: fsNumRange(80001, 80007).concat(fsNumRange(80024, 80028)),
        pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('E10', 1, 9), pick: true,
              label: 'วินิจฉัย E101-E109 (อันใดอันหนึ่ง)' }
        ]
    },
    'cgm': {
        name: 'ตรวจวัดระดับน้ำตาลต่อเนื่อง (CGM)',
        adp: fsNumRange(80029, 80031), pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('E10', 1, 9), pick: true,
              label: 'วินิจฉัย E101-E109 (อันใดอันหนึ่ง)' }
        ]
    },

    // ---- กองทุนยาสมุนไพร ----
    // เอกสารกำหนดแค่ 2 ข้อ: สิทธิ UCS/WEL และมียาที่ sks_product_category_id IN (3,4)
    // ไม่ได้กำหนดสัญชาติ จึงปิดเงื่อนไขคนไทยไว้
    'herbal-drug': {
        name: 'ยาสมุนไพร',
        adp: [], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        requireThai: false,
        adpWhere: `EXISTS (
                    SELECT 1 FROM opitemrece oh JOIN drugitems dh ON dh.icode = oh.icode
                    WHERE oh.vn = ov.vn AND CAST(dh.sks_product_category_id AS CHAR(10)) IN ('3','4'))`,
        itemFrom: `FROM opitemrece o3 JOIN drugitems n3 ON n3.icode = o3.icode
                   WHERE o3.vn = ov.vn AND CAST(n3.sks_product_category_id AS CHAR(10)) IN ('3','4')`,
        checks: []
    },

    // ---- กองทุนค่าสารเมทาโดน (Methadone) ----
    // ลำดับ 1-3 เป็นเงื่อนไขคัดกรอง (คนไทย · สิทธิ UCS/WEL · มียา HC07)
    // ลำดับ 4 เป็นประโยคเชื่อม ไม่ใช่เงื่อนไขของตัวเอง
    // ลำดับ 5-6 ผลตรวจที่ Tools เติมให้ได้ · ลำดับ 7 ผลรวมจำนวนยา · ลำดับ 8 รหัสที่ห้ามมี
    //
    // ลำดับ 3 รหัส HC07 ผูกไว้ที่ตารางยา (drugitems.nhso_adp_code) ไม่ใช่ nondrugitems
    // จึงต้องใส่ adpWhere / itemFrom มาเอง ไม่ใช้วิธีคัดด้วย ADP ตามปริยาย
    'methadone': {
        name: 'ค่าสารเมทาโดน (Methadone)',
        // adp คงไว้ให้เมนูตรวจสอบ ADP รู้ว่ากองทุนนี้ใช้รหัสอะไร
        adp: ['HC07'], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        adpWhere: `EXISTS (SELECT 1 FROM opitemrece om2 JOIN drugitems dm2 ON dm2.icode = om2.icode
                    WHERE om2.vn = ov.vn AND dm2.nhso_adp_code = 'HC07')`,
        itemFrom: `FROM opitemrece o3 JOIN drugitems n3 ON n3.icode = o3.icode
                   WHERE o3.vn = ov.vn AND n3.nhso_adp_code = 'HC07'`,
        // ลำดับที่ 7 — รวม qty ของยา HC07 ต่อ HN ตามช่วงวันที่ที่เลือก
        sumQty: { table: 'drugitems', codes: ['HC07'], label: 'ยา HC07' },
        // ลำดับที่ 8 — รหัสที่ห้ามมีของกองทุนนี้ มี SPECC เพิ่มจากค่ากลาง
        badAdp: ['WALKIN', 'ER-EXT', 'SPECC'],
        checks: [
            { kind: 'icd10', codes: ['F112'], label: 'วินิจฉัย F112' },
            { kind: 'icd9', codes: ['9425'], label: 'ICD9 9425' }
        ]
    },

    // ---- กองทุนบริการแพทย์ทางไกล (Telemedicine) ----
    // ลำดับ 4 คัดเฉพาะคนไข้กลุ่ม NCDs เป็นเงื่อนไขคัดกรอง ไม่ใช่ผลตรวจ
    'telemedicine': {
        name: 'บริการแพทย์ทางไกล (Telemedicine)',
        adp: ['TELMED'], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        dxWhere: '__NCD__',
        checks: []
    },

    // ---- กองทุนยา Clopidogrel ----
    // คัดจากยาที่ผูกชื่อพ้อง CLOPIDOGREL-HC07 ไว้ในตาราง drugitems_synonym
    'clopidogrel': {
        name: 'ยา Clopidogrel',
        adp: [], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        adpWhere: `EXISTS (
                    SELECT 1 FROM opitemrece oc2
                    JOIN drugitems dc2 ON dc2.icode = oc2.icode
                    JOIN drugitems_synonym sy ON sy.icode = dc2.icode
                    WHERE oc2.vn = ov.vn AND sy.synonym_name = 'CLOPIDOGREL-HC07')`,
        itemFrom: `FROM opitemrece o3 JOIN drugitems n3 ON n3.icode = o3.icode
                   JOIN drugitems_synonym sy3 ON sy3.icode = n3.icode
                   WHERE o3.vn = ov.vn AND sy3.synonym_name = 'CLOPIDOGREL-HC07'`,
        checks: []
    },

    // ---- กองทุนบริการเก็บสิ่งส่งตรวจ (Out Lab) ----
    // ลำดับ 4 ต้องอยู่กลุ่ม NCDs (คัดกรอง) และต้องมี Z017 เป็นวินิจฉัยร่วม (ตรวจ แก้ไขได้)
    'out-lab': {
        name: 'บริการเก็บสิ่งส่งตรวจ (Out Lab)',
        adp: ['SPECC'], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        dxWhere: '__NCD__',
        checks: [
            { kind: 'icd10', codes: ['Z017'], label: 'วินิจฉัยร่วม Z017' }
        ]
    },

    'acupuncture-stroke': {
        name: 'ฝังเข็มร่วมกับกระตุ้นไฟฟ้า (โรคหลอดเลือดสมอง)',
        adp: ['58001'], pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        // ลำดับที่ 4 เลือกได้ว่าจะเติมวินิจฉัยที่ขาด หรือถอดค่าใช้จ่าย ADP 58001 ออกจากวิสิต
        cutOwnAdp: true,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('I6', 0, 9), pick: true,
              label: 'วินิจฉัย I60-I69 (อันใดอันหนึ่ง)' },
            { kind: 'icd10', codes: fsNumRange(78110, 78117).map(n => 'U' + n), pick: true,
              label: 'วินิจฉัย U78110-U78117 (อันใดอันหนึ่ง)' },
            // ICD10TM ผูกอยู่ที่ตัวรายการค่าใช้จ่าย (er_oper_code) ไม่ใช่ที่วิสิต
            // Tools แก้ให้ไม่ได้ ต้องไปตั้งค่าผูกหัตถการในโปรแกรมหลัก
            { kind: 'er_icd10tm', fixable: false,
              codes: ['9991801', '9991810', '9991811', '9021801', '9031801'],
              label: 'ICD10TM 9991801/9991810/9991811/9021801/9031801' }
        ]
    },

    // ---- กลุ่มอนามัยแม่และเด็ก + คัดกรอง สิทธิ UC / ข้าราชการ / ประกันสังคม ----
    'anc-visit': {
        name: 'ฝากครรภ์ (ANC)',
        adp: ['30010', '30011', '30012', '30013'],
        adpLabel: '30010/30011/30012/30013',
        sex: '2', ageMin: null, ageMax: null,
        // ห้ามมี 30012 กับ 30013 คู่กันในวิสิตเดียว ให้มีได้อย่างใดอย่างหนึ่ง
        // พบแล้วไม่ตัดทิ้งจากกองทุน แต่ติดธงไว้ให้เลือกลบตัวที่ไม่ต้องการ
        mutexAdp: { codes: ['30012', '30013'], label: 'ADP 30012 กับ 30013 ในวิสิตเดียวกัน' },
        checks: [
            { kind: 'icd10', codes: ['Z340', 'Z348'].concat(fsCodeRange('Z35', 0, 9)), pick: true,
              label: 'วินิจฉัย Z340/Z348/Z350-Z359 (อันใดอันหนึ่ง)' }
        ]
    },
    'pregnancy-test': {
        name: 'ทดสอบการตั้งครรภ์',
        adp: ['30014'],
        sex: '2', ageMin: null, ageMax: null,
        // เบิกได้ไม่เกิน 4 ครั้งต่อปีปฏิทิน นับจากจำนวนวิสิตของ HN เดียวกันที่มี ADP นี้
        limit: { max: 4, years: 1 },
        checks: [
            { kind: 'icd10', codes: ['Z320', 'Z321'], pick: true,
              label: 'วินิจฉัย Z320/Z321 (อันใดอันหนึ่ง)' }
        ]
    },
    'fit-test': {
        name: 'คัดกรองมะเร็งลำไส้ใหญ่และลำไส้ตรง (Fit test)',
        adp: ['90005'], ageMin: 50, ageMax: 70,
        checks: [
            { kind: 'icd10', codes: ['Z121'], label: 'วินิจฉัย Z121' }
        ]
    },
    'pnc': {
        name: 'การตรวจหลังคลอด (PNC)',
        adp: ['30015', '30016'],
        sex: '2', ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: ['Z392', 'Z391'], pick: true,
              label: 'วินิจฉัย Z392/Z391 (อันใดอันหนึ่ง)' }
        ]
    },
    'unsafe-abortion': {
        name: 'ป้องกันการยุติการตั้งครรภ์ที่ไม่ปลอดภัย',
        // ลำดับที่ 1 รับได้ 4 รหัส มีอย่างใดอย่างหนึ่งหรือมากกว่าหนึ่งก็เข้ากองทุน
        adp: ['OB022', 'AB001', 'AB002', 'AB003'],
        adpLabel: 'OB022/AB001/AB002/AB003',
        ageMin: null, ageMax: null,
        checks: [
            { kind: 'icd10', codes: fsCodeRange('O04', 0, 9), pick: true,
              label: 'วินิจฉัย O040-O049 (อันใดอันหนึ่ง)' },
            // ตรวจเฉพาะวิสิตที่มี AB003 เท่านั้น วิสิตที่มีแต่ OB022 ไม่ต้องมี ICD9 นี้
            { kind: 'icd9', codes: ['6951'], whenAdp: ['AB003'],
              label: 'ICD9 6951 (เฉพาะที่มี ADP AB003)' }
        ]
    },

    'instrument': {
        name: 'Instrument',
        // คัดกรองจากคุณสมบัติของเวชภัณฑ์ ไม่ได้ดูจาก ADP code
        // opitemrece.icode -> drugitems_property_list -> drugitems_property = 'Instrument_UCS'
        // ชื่อคอลัมน์ที่เก็บค่านี้ต่างกันไปตามรุ่น จึงให้ระบบไล่หาชื่อที่มีจริงตอนใช้งาน
        adp: [], adpLabel: 'Instrument_UCS',
        pttype: ['UCS', 'WEL'], ageMin: null, ageMax: null,
        propFilter: { value: 'Instrument_UCS', income: '02' },
        checks: []
    }
};

app.post('/api/get-feeschedule-simple', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo, sub } = cfg;
        const S = SIMPLE_FUNDS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนู: ' + sub });

        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const age = fsAgeExpr(isPg);
        const q = (list) => list.map(c => `'${c}'`).join(',');
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        // คัดกรองจากคุณสมบัติของเวชภัณฑ์ (กองทุน Instrument)
        // ชื่อคอลัมน์ที่เก็บชื่อคุณสมบัติต่างกันไปตามรุ่น จึงไล่หาชื่อที่มีจริงก่อน
        let propWhere = null, propItemFrom = null;
        if (S.propFilter) {
            let propCol = null;
            for (const c of ['name', 'drugitems_property_name', 'property_name']) {
                if (await fsHasColumn(cfg, 'drugitems_property', c)) { propCol = c; break; }
            }
            if (!propCol) {
                return res.json({
                    success: false,
                    error: 'ไม่พบคอลัมน์ชื่อคุณสมบัติในตาราง drugitems_property — ฐานข้อมูลนี้อาจไม่รองรับกองทุนนี้'
                });
            }
            // หมวดค่าใช้จ่าย (opitemrece.income) ระบุมาก็กรองเพิ่ม เช่นกองทุน Instrument ใช้หมวด 02
            const incCond = S.propFilter.income ? ` AND oi.income = '${S.propFilter.income}'` : '';
            propWhere = `EXISTS (
                    SELECT 1 FROM opitemrece oi
                    JOIN drugitems_property_list pl ON pl.icode = oi.icode
                    JOIN drugitems_property pp ON pp.drugitems_property_id = pl.drugitems_property_id
                    WHERE oi.vn = ov.vn${incCond} AND pp.${propCol} = '${S.propFilter.value}')`;
            // รายการที่เข้าเงื่อนไข เอาไว้แสดงในตารางแทนคอลัมน์ ADP
            propItemFrom = `
                    FROM opitemrece oi3
                    JOIN drugitems_property_list pl3 ON pl3.icode = oi3.icode
                    JOIN drugitems_property pp3 ON pp3.drugitems_property_id = pl3.drugitems_property_id
                    LEFT JOIN nondrugitems n3 ON n3.icode = oi3.icode
                    WHERE oi3.vn = ov.vn${S.propFilter.income ? ` AND oi3.income = '${S.propFilter.income}'` : ''}
                        AND pp3.${propCol} = '${S.propFilter.value}'`;
        }

        // ICD10TM ที่ผูกผ่าน er_oper_code (กองทุนฝังเข็ม)
        // เส้นทาง: opitemrece -> nondrugitems (ตาม ADP code) -> er_oper_code (ตาม icode) -> icd10tm
        let ER_TM_COL = null;
        if (S.checks.some(c => c.kind === 'er_icd10tm')) {
            for (const c of ['icd10tm', 'icd10tm_code', 'icd10tm_operation_code']) {
                if (await fsHasColumn(cfg, 'er_oper_code', c)) { ER_TM_COL = c; break; }
            }
        }

        // ICD10TM ต้องรู้ชื่อคอลัมน์จริงใน dttm ก่อน (แต่ละรุ่นเขียนไม่เหมือนกัน)
        let TM_COL = null, TM_SRC = null;
        if (S.checks.some(c => c.kind === 'icd10tm')) {
            const info = await fsFindDttmIcd10tmColumn(cfg);
            if (!info.col) {
                return res.json({
                    success: false,
                    error: 'ไม่พบคอลัมน์ ICD10TM ในตาราง dttm — คอลัมน์ที่มีคือ: '
                         + (info.all.length ? info.all.join(', ') : '(ไม่มีคอลัมน์ที่มีคำว่า icd10tm เลย)')
                });
            }
            TM_COL = info.col;
            TM_SRC = 'dttm.' + TM_COL;
        }

        // เงื่อนไข "มีรหัสนี้ไหม" แยกตามชนิด
        const checkExpr = (c) => {
            if (c.kind === 'icd10')
                return `EXISTS (SELECT 1 FROM ovstdiag dd WHERE dd.vn = ov.vn AND dd.icd10 IN (${q(c.codes)}))`;
            if (c.kind === 'icd9')
                return `(EXISTS (SELECT 1 FROM doctor_operation dq WHERE dq.vn = ov.vn AND dq.icd9 IN (${q(c.codes)}))
                         OR EXISTS (SELECT 1 FROM ovstdiag dv WHERE dv.vn = ov.vn AND dv.icd10 IN (${q(c.codes)})))`;
            if (c.kind === 'er_icd10tm') {
                // ไม่มีคอลัมน์ในฐานข้อมูลนี้ ถือว่าเช็คไม่ได้ ให้ตกเป็นไม่ผ่านแล้วแจ้งในข้อความ
                if (!ER_TM_COL) return '1=0';
                return `EXISTS (
                    SELECT 1 FROM opitemrece oe
                    JOIN nondrugitems ne ON ne.icode = oe.icode AND ne.nhso_adp_code IN (${q(c.adp || S.adp)})
                    JOIN er_oper_code ec ON ec.icode = ne.icode
                    WHERE oe.vn = ov.vn AND ec.${ER_TM_COL} IN (${q(c.codes)}))`;
            }
            // icd10tm : ผูกผ่านรายการค่าใช้จ่าย opitemrece -> dttm
            return `EXISTS (SELECT 1 FROM opitemrece ot JOIN dttm dt ON dt.icode = ot.icode
                            WHERE ot.vn = ov.vn AND dt.${TM_COL} IN (${q(c.codes)}))`;
        };

        // ADP ที่ห้ามมีในวิสิต — กองทุนไหนมีรายการของตัวเองให้ใส่ badAdp มา
        // (เมทาโดนมี SPECC เพิ่ม แต่กองทุน Out Lab ใช้ SPECC เป็นรหัสของตัวเอง จึงห้ามใส่ไว้ที่ค่ากลาง)
        const BAD = S.badAdp || SIMPLE_BAD_ADP;

        const hasBad = `EXISTS (
                    SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                    WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${q(BAD)}))`;

        // รหัส ADP ที่ห้ามมีคู่กันในวิสิตเดียว (กองทุน ANC — 30012 กับ 30013)
        // ติดธงเฉพาะวิสิตที่มีครบทุกตัวในกลุ่ม มีตัวเดียวถือว่าถูกต้อง
        const MX = S.mutexAdp || null;
        const hasAllMx = MX ? MX.codes.map(c => `EXISTS (
                    SELECT 1 FROM opitemrece om JOIN nondrugitems nm ON nm.icode = om.icode
                    WHERE om.vn = ov.vn AND nm.nhso_adp_code = '${c}')`).join(' AND ') : null;

        // ผลรวมจำนวน (qty) ของรายการที่กองทุนสนใจ — ต่อวิสิต และต่อ HN ตามช่วงวันที่ที่เลือก
        // ช่วงวันที่ฝังเป็นค่าคงที่ในคำสั่ง (ตรวจรูปแบบก่อนฝัง) เพราะ MySQL นับ ? ตามลำดับที่เขียน
        // ถ้าใส่ ? เพิ่มในส่วน SELECT พารามิเตอร์ของ WHERE จะเลื่อนตามไปด้วย
        const SQ = S.sumQty || null;
        const dlit = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? `'${v}'` : 'NULL';
        let sqVisitExpr = null, sqHnExpr = null, sqVisitLabel = null, sqHnLabel = null;
        if (SQ) {
            const sqBase = `FROM opitemrece oq JOIN ${SQ.table} dq ON dq.icode = oq.icode
                            WHERE dq.nhso_adp_code IN (${q(SQ.codes)})`;
            sqVisitExpr  = `(SELECT COALESCE(SUM(oq.qty), 0) ${sqBase} AND oq.vn = ov.vn)`;
            // ยอดรวมต่อ HN นับจาก "วิสิตที่อยู่ในตารางนี้" คือยึดวันที่ของ ovst ไม่ใช่วันที่ของบรรทัดค่าใช้จ่าย
            // (บางรายการลงวันที่ต่างจากวันที่มารับบริการ ถ้ายึดวันที่ของค่าใช้จ่าย ยอดรวมจะน้อยกว่ายอดในวิสิตได้)
            sqHnExpr     = `(SELECT COALESCE(SUM(oq.qty), 0) ${sqBase}
                             AND EXISTS (SELECT 1 FROM ovst ov2
                                          WHERE ov2.vn = oq.vn AND ov2.hn = ov.hn
                                            AND ov2.vstdate BETWEEN ${dlit(dateFrom)} AND ${dlit(dateTo)}
                                            AND COALESCE(ov2.an, '') IN ('', '0')))`;
            sqVisitLabel = 'จำนวน ' + SQ.label + ' ในวิสิตนี้';
            sqHnLabel    = 'จำนวน ' + SQ.label + ' รวมต่อ HN (ตามช่วงวันที่ที่เลือก)';
        }

        // เงื่อนไขที่ใส่ whenAdp ไว้ ต้องรู้ด้วยว่าวิสิตนี้มี ADP นั้นไหม
        // ไม่มี = ไม่ใช่บริการกลุ่มนั้น จึงไม่ต้องตรวจและไม่ติดธง
        const whenExpr = (c) => `EXISTS (
                    SELECT 1 FROM opitemrece ow JOIN nondrugitems nw ON nw.icode = ow.icode
                    WHERE ow.vn = ov.vn AND nw.nhso_adp_code IN (${q(c.whenAdp)}))`;

        const flagCols = S.checks.map((c, i) =>
            `                ${yn(checkExpr(c))} AS "f_c${i}",` +
            (c.whenAdp ? `\n                ${yn(whenExpr(c))} AS "f_w${i}",` : '')
        ).join('\n');

        const dxAgg   = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const icd9Agg = fsAgg(isPg, 'dop.icd9', `FROM doctor_operation dop WHERE dop.vn = ov.vn AND dop.icd9 IS NOT NULL AND dop.icd9 <> ''`);
        // กองทุนที่คัดกรองด้วยคุณสมบัติเวชภัณฑ์ ให้แสดงชื่อรายการที่เข้าเงื่อนไขแทนรายการตาม ADP
        const adpItemAgg = propItemFrom
            ? fsAgg(isPg, 'n3.name', propItemFrom)
            // กองทุนที่ไม่ได้คัดด้วย ADP ให้บอกมาว่าจะเอาชื่อรายการจากไหน
            : S.itemFrom
                ? fsAgg(isPg, S.itemCol || 'n3.name', S.itemFrom)
                : fsAgg(isPg, 'n3.name', `FROM opitemrece o3 JOIN nondrugitems n3 ON n3.icode = o3.icode WHERE o3.vn = ov.vn AND n3.nhso_adp_code IN (${q(S.adp)})`);
        const badAdpAgg  = fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${q(BAD)})`);
        const adpAllAgg  = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);
        // ค่า ICD10TM ของค่าใช้จ่ายจริง เอามาแสดงให้เห็นว่าตั้งไว้เป็นอะไร
        const erTmAgg = ER_TM_COL ? fsAgg(isPg, `ec2.${ER_TM_COL}`, `
                    FROM opitemrece oe2
                    JOIN nondrugitems ne2 ON ne2.icode = oe2.icode AND ne2.nhso_adp_code IN (${q(S.adp)})
                    JOIN er_oper_code ec2 ON ec2.icode = ne2.icode
                    WHERE oe2.vn = ov.vn AND ec2.${ER_TM_COL} IS NOT NULL AND ec2.${ER_TM_COL} <> ''`) : `NULL`;

        const tmAgg = TM_COL ? fsAgg(isPg, `dt2.${TM_COL}`,
            `FROM opitemrece ot2 JOIN dttm dt2 ON dt2.icode = ot2.icode
             WHERE ot2.vn = ov.vn AND dt2.${TM_COL} IS NOT NULL AND dt2.${TM_COL} <> ''`) : null;

        // เพดานจำนวนครั้ง เช่น ทดสอบการตั้งครรภ์เบิกได้ไม่เกิน 4 ครั้งต่อปีปฏิทิน
        // นับจำนวนวิสิตของ HN เดียวกันที่มี ADP ของกองทุนนี้ในช่วงเวลาที่กำหนด
        let usedExpr = '0', usedLabel = null, limitText = null, overExpr = '1=0';
        if (S.limit) {
            const periodCond = S.limit.years === 1
                ? (isPg ? `EXTRACT(YEAR FROM oc.vstdate) = EXTRACT(YEAR FROM ov.vstdate)`
                        : `YEAR(oc.vstdate) = YEAR(ov.vstdate)`)
                : (isPg ? `oc.vstdate BETWEEN (ov.vstdate - INTERVAL '${S.limit.years} years') AND ov.vstdate`
                        : `oc.vstdate BETWEEN DATE_SUB(ov.vstdate, INTERVAL ${S.limit.years} YEAR) AND ov.vstdate`);
            const periodLabel = S.limit.years === 1 ? 'ในปีปฏิทินเดียวกัน' : `ย้อนหลัง ${S.limit.years} ปี`;
            usedExpr = `(SELECT COUNT(DISTINCT oc.vn)
                           FROM opitemrece oc JOIN nondrugitems nc ON nc.icode = oc.icode
                           WHERE oc.hn = ov.hn AND nc.nhso_adp_code IN (${q(S.adp)}) AND ${periodCond})`;
            usedLabel = `จำนวนครั้งสะสม ${periodLabel}`;
            limitText = `ไม่เกิน ${S.limit.max} ครั้ง ${periodLabel}`;
            overExpr = `${usedExpr} > ${S.limit.max}`;
        }

        // ช่วงอายุ — ไม่ระบุขอบบนก็เช็คแค่ขั้นต่ำ ไม่ระบุทั้งคู่คือกองทุนที่ไม่จำกัดอายุ
        const noMin = (S.ageMin === null || S.ageMin === undefined);
        const noMax = (S.ageMax === null || S.ageMax === undefined);
        const ageCond = (noMin && noMax) ? '1=1'
            : noMax ? `${age} >= ${S.ageMin}`
            : noMin ? `${age} <= ${S.ageMax}`
            : `${age} BETWEEN ${S.ageMin} AND ${S.ageMax}`;

        // สิทธิที่รับ — กองทุนไหนไม่ระบุใช้ค่ากลาง (UCS, WEL, OFC, SSS)
        const ptList = S.pttype || SIMPLE_PTTYPE;

        // ป้ายชื่อคอลัมน์ ADP — รหัสที่เป็นช่วงยาว ๆ ย่อเป็น ตัวแรก-ตัวสุดท้าย ไม่งั้นหัวตารางยาวเกิน
        const itemHead = !S.adp.length ? 'รายการ' : 'รายการ ADP';
        // รหัสเกิน 3 ตัวจะย่อเป็น ตัวแรก-ตัวสุดท้าย เว้นแต่กองทุนระบุ adpLabel มาเอง
        const adpLabel = !S.adp.length ? (S.adpLabel || 'ที่เข้าเงื่อนไข')
            : (S.adpLabel || (S.adp.length > 3 ? (S.adp[0] + '-' + S.adp[S.adp.length - 1]) : S.adp.join('/')));

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.sex                                    AS "เพศ",
                pt.birthday                               AS "วันเกิด",
                ${age}                                    AS "อายุ (ปี)",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
${flagCols}
                ${yn(hasBad)}                             AS "f_bad",
                ${MX ? yn(hasAllMx) + ' AS "f_mx",' : ''}
                ${SQ ? sqVisitExpr + ' AS "f_sqv", ' + sqHnExpr + ' AS "f_sqh",' : ''}
                ${usedLabel ? usedExpr + ' AS "f_used", ' + yn(overExpr) + ' AS "f_over",' : ''}
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${icd9Agg}                                AS "ICD9 ในวิสิต",
                ${tmAgg ? tmAgg + '                       AS "ICD10TM ในวิสิต",' : ''}
                ${S.checks.some(c => c.kind === 'er_icd10tm') ? erTmAgg + ' AS "ICD10TM ของค่าใช้จ่าย",' : ''}
                ${adpItemAgg}                             AS "${itemHead} ${adpLabel}",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- เงื่อนไขค่าใช้จ่าย: ปกติดูจาก ADP code
                -- กองทุนที่คัดกรองด้วยวิธีอื่นให้ใส่ adpWhere มาแทน (เช่น Instrument)
                AND ${propWhere || S.adpWhere || `EXISTS (
                    SELECT 1 FROM opitemrece o
                    JOIN nondrugitems n ON n.icode = o.icode
                    WHERE o.vn = ov.vn AND n.nhso_adp_code IN (${q(S.adp)})
                )`}
                -- คนไทยเท่านั้น (กองทุนที่เอกสารไม่ได้กำหนดสัญชาติ ให้ใส่ requireThai: false)
                AND ${S.requireThai === false ? '1=1' : "pt.nationality = '99'"}
                -- คัดกรองด้วยวินิจฉัย เช่น กลุ่ม NCDs (ไม่ระบุ = ไม่กรอง)
                AND ${S.dxWhere === '__NCD__' ? ncdDxWhere(q) : (S.dxWhere || '1=1')}
                -- เพศที่กองทุนกำหนด (ไม่ระบุ = รับทุกเพศ)
                AND ${S.sex ? `pt.sex = '${S.sex}'` : '1=1'}
                -- ช่วงอายุ (1=1 คือกองทุนที่ไม่จำกัดอายุ)
                AND ${ageCond}
                -- สิทธิที่รับ
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2
                    WHERE p2.hipdata_code IN (${q(ptList)})
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            const problems = [];
            let canAdd = false;

            // เงื่อนไขที่ผูกกับ ADP ตัวใดตัวหนึ่ง จะตรวจเฉพาะวิสิตที่มี ADP นั้นจริง
            const active = (c, i) => !c.whenAdp || Y(r['f_w' + i]);

            S.checks.forEach((c, i) => {
                if (!active(c, i)) return;
                if (Y(r['f_c' + i])) return;
                if (c.fixable === false) {
                    problems.push('ขาด ' + c.label + ' (ลงหัตถการเอง)');
                } else {
                    problems.push('ต้องเพิ่ม ' + c.label);
                    canAdd = true;
                }
            });

            const bad = Y(r.f_bad);
            if (bad) problems.push('ต้องตัด ADP ' + BAD.join('/'));

            // มีรหัสที่ห้ามอยู่คู่กันครบทั้งกลุ่ม ให้เลือกลบตัวใดตัวหนึ่งออก
            const dup = MX ? Y(r.f_mx) : false;
            if (dup) problems.push('ต้องตัด ADP ' + MX.codes.join(' หรือ ') + ' ให้เหลืออย่างใดอย่างหนึ่ง');

            const over = Y(r.f_over);
            if (over) problems.push('เกินเพดาน ' + limitText);

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': canAdd ? 'Y' : 'N',
                'ต้องตัด': (bad || dup) ? 'Y' : 'N',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'],
                'วันเกิด': r['วันเกิด'],
                'อายุ (ปี)': r['อายุ (ปี)'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'hipdata_code': r['hipdata_code']
            };
            S.checks.forEach((c, i) => {
                o[c.label] = !active(c, i) ? 'ไม่ต้องตรวจ' : (Y(r['f_c' + i]) ? 'มี' : 'ไม่มี');
            });
            if (MX) o[MX.label] = dup ? 'ซ้ำกัน — ต้องเหลือตัวเดียว' : 'ไม่ซ้ำ';
            if (SQ) {
                o[sqVisitLabel] = Number(r['f_sqv'] || 0);
                o[sqHnLabel]    = Number(r['f_sqh'] || 0);
            }
            if (usedLabel) o[usedLabel] = r['f_used'];
            o['_bad'] = [].concat(
                S.checks.filter((c, i) => active(c, i) && !Y(r['f_c' + i])).map(c => c.label),
                over ? [usedLabel] : [],
                dup ? [MX.label] : [],
                bad ? ['ADP ที่ต้องตัด'] : []);
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['ICD9 ในวิสิต'] = r['ICD9 ในวิสิต'];
            if (tmAgg) o['ICD10TM ในวิสิต'] = r['ICD10TM ในวิสิต'];
            if (S.checks.some(c => c.kind === 'er_icd10tm')) {
                var erTm = r['ICD10TM ของค่าใช้จ่าย'];
                o['ICD10TM ของค่าใช้จ่าย'] =
                    (erTm === null || erTm === undefined || String(erTm).trim() === '')
                        ? 'ตรวจสอบข้อมูล ICD10TM' : String(erTm).trim();
            }
            o[itemHead + ' ' + adpLabel] = r[itemHead + ' ' + adpLabel];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;

        const out = {
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            overLimit: rows.filter(r => String(r['สิ่งที่ต้องแก้']).indexOf('เกินเพดาน') !== -1).length,
            limitText: limitText || undefined,
            pttypeUsed: ptList.join('/')
        };
        if (TM_SRC) out.icd10tmSource = TM_SRC;
        res.json(out);
    } catch (error) {
        console.error('feeschedule-simple error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// กองทุนคัดกรอง — Tools ตัดค่าใช้จ่ายที่ไม่ควรมีออกจากวิสิตที่เลือก
// ----------------------------------------------------------------------------
//   1. ADP WALKIN / ER-EXT  ตัดออกทุกวิสิตที่เลือก (เหมือนเมนูอื่น)
//   2. กองทุนที่ตั้ง mutexAdp ไว้ (ANC — 30012 กับ 30013 ห้ามอยู่คู่กันในวิสิตเดียว)
//      ถ้าวิสิตนั้นมีครบทั้งคู่ จะตัดเฉพาะรหัสที่ผู้ใช้เลือกมาใน cutPick ออก
//      วิสิตที่มีอยู่แล้วแค่ตัวเดียว จะไม่ถูกแตะ (ไม่งั้นกองทุนจะหายไปทั้งวิสิต)
// รหัสที่ตัดได้มาจาก SIMPLE_FUNDS ฝั่ง server ตาม sub ที่ส่งมา ไม่รับรหัสอิสระจากหน้าเว็บ
// ============================================================================
app.post('/api/delete-feeschedule-simple-cut', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const { host, port, database, user, password, type, vns, sub, cutPick } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });
        const S = SIMPLE_FUNDS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนู: ' + sub });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : `?`;
        const MX = S.mutexAdp || null;
        const BAD = S.badAdp || SIMPLE_BAD_ADP;   // รหัสที่ห้ามมีของกองทุนนี้
        // รหัสที่จะตัดเมื่อพบซ้ำกัน ต้องเป็นรหัสในกลุ่มจริง ไม่งั้นถอยไปตัวแรก
        const pick = (MX && MX.codes.indexOf(cutPick) !== -1) ? cutPick : (MX ? MX.codes[0] : null);

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) {
                const r = await conn.query(sql, params || []);
                return { rows: r.rows, affected: r.rowCount || 0 };
            }
            const [r] = await conn.execute(sql, params || []);
            return { rows: Array.isArray(r) ? r : [], affected: r.affectedRows || 0 };
        };

        let deleted = 0, removedRows = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, removed: [], skip: [], error: null };
                try {
                    // ---- WALKIN / ER-EXT ----
                    const badMarks = BAD.map((_, i) => P(i + 2)).join(`,`);
                    const rb = await q(
                        `DELETE FROM opitemrece WHERE vn = ${P(1)} AND icode IN (
                             SELECT icode FROM nondrugitems WHERE nhso_adp_code IN (${badMarks}))`,
                        [vn].concat(BAD));
                    if (rb.affected) { detail.removed.push('ADP ' + BAD.join('/') + ' ' + rb.affected + ' รายการ'); }
                    removedRows += rb.affected;

                    // ---- รหัสที่ห้ามอยู่คู่กัน ----
                    if (MX) {
                        const mxMarks = MX.codes.map((_, i) => P(i + 2)).join(`,`);
                        const got = await q(
                            `SELECT DISTINCT n.nhso_adp_code AS code
                               FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                              WHERE o.vn = ${P(1)} AND n.nhso_adp_code IN (${mxMarks})`,
                            [vn].concat(MX.codes));
                        const have = got.rows.map(x => String(x.code || x.CODE).trim());
                        const all = MX.codes.every(c => have.indexOf(c) !== -1);
                        if (!all) {
                            detail.skip.push('ADP ' + MX.codes.join('/') + ' ไม่ได้อยู่คู่กันในวิสิตนี้ จึงไม่ตัด');
                            skipped++;
                        } else {
                            const rm = await q(
                                `DELETE FROM opitemrece WHERE vn = ${P(1)} AND icode IN (
                                     SELECT icode FROM nondrugitems WHERE nhso_adp_code = ${P(2)})`,
                                [vn, pick]);
                            detail.removed.push('ADP ' + pick + ' ' + rm.affected + ' รายการ (เหลือ ' +
                                MX.codes.filter(c => c !== pick).join('/') + ')');
                            removedRows += rm.affected;
                        }
                    }
                    deleted++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, deleted, removedRows, skipped, failed, errors, results });
    } catch (error) {
        console.error('delete-feeschedule-simple-cut error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// กองทุนคัดกรอง — Tools เติมวินิจฉัย/ICD9 ที่ขาดให้วิสิตที่เลือก
// ----------------------------------------------------------------------------
// รหัสมาจาก SIMPLE_FUNDS ฝั่ง server ตาม sub ที่ส่งมา ไม่รับรหัสอิสระจากหน้าเว็บ
// เงื่อนไขที่ยอมรับหลายรหัส (pick) จะลงรหัสที่ผู้ใช้เลือกจาก dropdown (pickCode)
// กองทุนที่มีกลุ่ม "อันใดอันหนึ่ง" หลายกลุ่ม จะส่งมาหลายค่า (pickCode, pickCode2, ...)
// แต่ละกลุ่มหยิบเฉพาะค่าที่เป็นรหัสของกลุ่มตัวเอง ที่เหลือถอยไปใช้ตัวแรกของกลุ่ม
// ICD10TM ไม่เติมให้ เพราะต้องลงหัตถการในโปรแกรมหลัก
// เช็คซ้ำก่อนเขียนทุกรายการ ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-simple-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const { host, port, database, user, password, type, vns, sub } = req.body;
        // รับค่าที่เลือกจาก dropdown ทุกอัน (pickCode, pickCode2, ...)
        const picks = Object.keys(req.body)
            .filter(k => /^pickCode\d*$/.test(k))
            .map(k => req.body[k])
            .filter(v => typeof v === 'string' && v);
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const S = SIMPLE_FUNDS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนู: ' + sub });

        const fixable = (S.checks || []).filter(c => c.fixable !== false);
        if (!fixable.length) return res.json({ success: false, error: 'เมนูนี้ไม่มีรหัสที่เพิ่มได้' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];
        const usedCodes = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    for (const c of fixable) {
                        // เงื่อนไขที่ผูกกับ ADP ตัวใดตัวหนึ่ง ถ้าวิสิตนี้ไม่มี ADP นั้นก็ไม่ต้องเติม
                        if (c.whenAdp) {
                            const wm = c.whenAdp.map((_, i) => P(i + 2)).join(',');
                            const own = await q(
                                `SELECT 1 AS x FROM opitemrece ow JOIN nondrugitems nw ON nw.icode = ow.icode
                                 WHERE ow.vn = ${P(1)} AND nw.nhso_adp_code IN (${wm})`,
                                [vn].concat(c.whenAdp));
                            if (!own.length) {
                                detail.skip.push('ไม่มี ADP ' + c.whenAdp.join('/') + ' จึงไม่ต้องเติม ' + c.label);
                                continue;
                            }
                        }
                        // กลุ่มนี้มีรหัสใดรหัสหนึ่งอยู่แล้วก็ถือว่าผ่าน ไม่ลงซ้ำ
                        const marks = c.codes.map((_, i) => P(i + 2)).join(',');
                        let hit = await q(
                            `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 IN (${marks})`,
                            [vn].concat(c.codes));
                        if (!hit.length && c.kind === 'icd9') {
                            hit = await q(
                                `SELECT 1 AS x FROM doctor_operation WHERE vn = ${P(1)} AND icd9 IN (${marks})`,
                                [vn].concat(c.codes));
                        }
                        if (hit.length) { detail.skip.push('มี ' + c.label + ' อยู่แล้ว'); skipped++; continue; }

                        // เลือกรหัสที่จะลง: ตามที่ผู้ใช้เลือกไว้ของกลุ่มนี้ ถ้าไม่มีก็ใช้ตัวแรก
                        const chosen = c.pick ? picks.filter(p => c.codes.indexOf(p) !== -1)[0] : null;
                        const code = chosen || c.codes[0];

                        if (isPg) {
                            const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        } else {
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                [v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        }
                        detail.added.push(code);
                        if (usedCodes.indexOf(code) === -1) usedCodes.push(code);
                        added++;
                    }
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added, skipped, failed, errors, results, codes: usedCodes });
    } catch (error) {
        console.error('add-feeschedule-simple-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// Fee Schedule — กองทุน CA CANCER
// ----------------------------------------------------------------------------
// ตรวจสอบตามลำดับ
//   ลำดับที่ 1  Principal Diagnosis (ovstdiag.diagtype = '1') ต้องเป็นรหัสมะเร็ง
//               รหัสขึ้นต้นด้วย C ทั้งหมด และ D45, D471, D472, D473
//   ลำดับที่ 2  ต้องเป็นคนไทย patient.nationality = '99'
//   ลำดับที่ 3  สิทธิ UCS, WEL
//   ลำดับที่ 4  แยกเป็น 4 กรณีตามบริการที่ได้รับในวิสิตนั้น
//               กรณี 1  ฉายแสงอย่างเดียว (ADP ขึ้นต้น RTX) -> ต้องมี Z510 + ICD9 9224
//               กรณี 2  เคมีบำบัดอย่างเดียว (ยาใน drugitems ที่ nhso_adp_type_id = 6)
//                       -> ต้องมี Z511 + ICD9 9925
//               กรณี 3  มีทั้งคู่ -> ต้องมี Z510, Z511, ICD9 9224, 9925
//               กรณี 4  มาพบแพทย์เฉย ๆ -> ไม่ต้องมีรหัสพวกนี้ ถ้ามีถือว่าเกิน ลบออกได้
//   ลำดับที่ 5  ตรวจการลงทะเบียนคลินิกมะเร็ง (clinicmember + clinic ที่
//               hosxp_clinic_type_id = 7) และดึง Protocol จาก
//               clinic_subtype.nhso_export_code
//   ลำดับที่ 6  ต้องมีค่าใช้จ่าย ADP Code = CANCER — ไม่มีให้ Tools คีย์เพิ่มได้
//   ลำดับที่ 7  ต้องไม่มี ADP WALKIN / ER-EXT — ถ้ามี Tools ลบออกให้ได้
//
// ลำดับ 1-3 เป็นเงื่อนไขคัดกรอง ลำดับ 4-7 เป็นผลตรวจที่ติดธงไว้ให้จัดการ
// ============================================================================
const CANCER_RTX_PREFIX = 'RTX';
const CANCER_CHEMO_TYPE = '6';          // drugitems.nhso_adp_type_id
const CANCER_ADP        = 'CANCER';
const CANCER_CLINIC_TYPE = '7';         // clinic.hosxp_clinic_type_id
const CANCER_BAD_ADP    = ['WALKIN', 'ER-EXT'];

// ค่าบริการผู้ป่วยนอก — ดูว่าวิสิตนั้นอยู่ในเวลาหรือนอกเวลา (เทียบ ovst.vsttime กับตาราง visit_type)
// visit_type = 'I' คือในเวลา นอกนั้น (H/O/S) ถือเป็นนอกเวลา
const CANCER_OPFEE_IN   = '55020';   // ค่าบริการผู้ป่วยนอก ในเวลาราชการ
const CANCER_OPFEE_OUT  = '55021';   // ค่าบริการผู้ป่วยนอก นอกเวลาราชการ
const CANCER_OPFEE_ALL  = [CANCER_OPFEE_IN, CANCER_OPFEE_OUT];
const CANCER_OPFEE_PRICE = 50;       // ราคาที่ใช้เวลา Tools เพิ่มรายการให้

// รหัสที่ต้องมีคู่กับบริการแต่ละแบบ
const CANCER_RTX_CODES   = { dx: 'Z510', icd9: '9224' };   // ฉายแสง
const CANCER_CHEMO_CODES = { dx: 'Z511', icd9: '9925' };   // เคมีบำบัด
const CANCER_ALL_EXTRA   = ['Z510', 'Z511', '9925', '9224'];

// รหัสวินิจฉัยที่ถือว่าเป็นมะเร็งสำหรับกองทุนนี้
//   - รหัสขึ้นต้นด้วย C ทั้งหมด
//   - บวก D45 (polycythaemia vera) และ D471, D472, D473
// รหัสจริงบางตัวยาวกว่า 3 ตัว (เช่น C509) จึงเทียบแบบตัดหัวตามความยาวของแต่ละกลุ่ม
const CANCER_D_CODES3 = ['D45'];
const CANCER_D_CODES4 = ['D471', 'D472', 'D473'];

function fsCancerDxCond(alias, quote) {
    return '(' + alias + ".icd10 LIKE 'C%'" +
           ' OR SUBSTRING(' + alias + '.icd10, 1, 3) IN (' + quote(CANCER_D_CODES3) + ')' +
           ' OR SUBSTRING(' + alias + '.icd10, 1, 4) IN (' + quote(CANCER_D_CODES4) + '))';
}

// ตาราง/คอลัมน์บางตัวไม่มีใน HOSxP ทุกรุ่น จึงต้องถามจาก schema ก่อนใช้
async function fsHasColumn(cfg, table, column) {
    const isPg = cfg.type === 'postgresql';
    const sql = isPg
        ? `SELECT 1 AS x FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`
        : `SELECT 1 AS x FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?`;
    try {
        const rows = await fsRun(cfg, sql, isPg ? [table, column] : [cfg.database, table, column]);
        return rows.length > 0;
    } catch (e) { return false; }
}

app.post('/api/get-feeschedule-cancer', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const q = (list) => list.map(c => `'${c}'`).join(',');
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        // Protocol อ่านได้เฉพาะรุ่นที่มี clinicmember.clinic_subtype_id และตาราง clinic_subtype
        const hasSubtypeCol = await fsHasColumn(cfg, 'clinicmember', 'clinic_subtype_id');
        // Protocol มะเร็งอยู่ที่ clinic_subtype.nhso_export_code
        // บางรุ่นอาจใช้ชื่ออื่น จึงไล่หาชื่อที่มีจริงในฐานข้อมูลนั้น
        let PROTO_COL = null;
        for (const c of ['nhso_export_code', 'nhso_cancer_type_code', 'export_code']) {
            if (await fsHasColumn(cfg, 'clinic_subtype', c)) { PROTO_COL = c; break; }
        }
        const canProtocol = hasSubtypeCol && !!PROTO_COL;

        const cancerPrefix = fsCancerDxCond('dm', q);

        // ---- ค่าบริการผู้ป่วยนอก ----
        const hasOpFee = `EXISTS (
                    SELECT 1 FROM opitemrece ofe JOIN nondrugitems nfe ON nfe.icode = ofe.icode
                    WHERE ofe.vn = ov.vn AND nfe.nhso_adp_code IN (${q(CANCER_OPFEE_ALL)}))`;
        const opFeeAgg = fsAgg(isPg, "CONCAT(nf2.nhso_adp_code, ' ', of2.sum_price)",
            `FROM opitemrece of2 JOIN nondrugitems nf2 ON nf2.icode = of2.icode
             WHERE of2.vn = ov.vn AND nf2.nhso_adp_code IN (${q(CANCER_OPFEE_ALL)})`);
        // ช่วงเวลาของวิสิต อ่านจากตาราง visit_type โดยเทียบกับ ovst.vsttime
        const visitTypeExpr = `(SELECT vt.visit_type FROM visit_type vt
                    WHERE ov.vsttime BETWEEN vt.time_range_begin AND vt.time_range_end
                    ORDER BY vt.visit_type LIMIT 1)`;

        // ---- ลำดับที่ 4 : บริการที่ได้รับ ----
        const hasRtx = `EXISTS (
                    SELECT 1 FROM opitemrece orx JOIN nondrugitems nrx ON nrx.icode = orx.icode
                    WHERE orx.vn = ov.vn AND nrx.nhso_adp_code LIKE '${CANCER_RTX_PREFIX}%')`;
        const hasChemo = `EXISTS (
                    SELECT 1 FROM opitemrece oc JOIN drugitems dg ON dg.icode = oc.icode
                    WHERE oc.vn = ov.vn AND CAST(dg.nhso_adp_type_id AS ${isPg ? 'TEXT' : 'CHAR'}) = '${CANCER_CHEMO_TYPE}')`;
        // มียาอะไรก็ได้ในวิสิตนี้ — ใช้เป็นเงื่อนไขก่อนคิดค่าบริการ OP 50 บาท
        const hasAnyDrug = `EXISTS (
                    SELECT 1 FROM opitemrece od JOIN drugitems dd2 ON dd2.icode = od.icode
                    WHERE od.vn = ov.vn)`;

        // มีรหัสนี้ไหม — ICD10 ดูที่ ovstdiag, ICD9 ดูทั้ง doctor_operation และ ovstdiag
        const hasDx = (code) => `EXISTS (SELECT 1 FROM ovstdiag dd WHERE dd.vn = ov.vn AND dd.icd10 = '${code}')`;
        // ICD9 อยู่ได้สองที่ ต้องแยกให้รู้ว่าอยู่ที่ไหน เพราะ Tools ลบได้เฉพาะใน ovstdiag
        const opInDiag = (code) => `EXISTS (SELECT 1 FROM ovstdiag dv WHERE dv.vn = ov.vn AND dv.icd10 = '${code}')`;
        const opInProc = (code) => `EXISTS (SELECT 1 FROM doctor_operation dq WHERE dq.vn = ov.vn AND dq.icd9 = '${code}')`;

        const hasAdpCancer = `EXISTS (
                    SELECT 1 FROM opitemrece oa JOIN nondrugitems na ON na.icode = oa.icode
                    WHERE oa.vn = ov.vn AND na.nhso_adp_code = '${CANCER_ADP}')`;
        const hasBad = `EXISTS (
                    SELECT 1 FROM opitemrece ob JOIN nondrugitems nb ON nb.icode = ob.icode
                    WHERE ob.vn = ov.vn AND nb.nhso_adp_code IN (${q(CANCER_BAD_ADP)}))`;

        // ---- ลำดับที่ 5 : คลินิกมะเร็ง ----
        const inCancerClinic = `EXISTS (
                    SELECT 1 FROM clinicmember cm JOIN clinic cl ON cl.clinic = cm.clinic
                    WHERE cm.hn = ov.hn AND cl.hosxp_clinic_type_id = '${CANCER_CLINIC_TYPE}')`;
        // ดึง Protocol เฉพาะสมาชิกคลินิกมะเร็ง (clinic.hosxp_clinic_type_id = 7) ที่ระบุ clinic_subtype_id ไว้แล้ว
        const protocolAgg = canProtocol
            ? fsAgg(isPg, 'cs.' + PROTO_COL, `
                    FROM clinicmember cm2
                    JOIN clinic cl2 ON cl2.clinic = cm2.clinic
                    JOIN clinic_subtype cs ON cs.clinic_subtype_id = cm2.clinic_subtype_id
                    WHERE cm2.hn = ov.hn AND cl2.hosxp_clinic_type_id = '${CANCER_CLINIC_TYPE}'
                      AND cm2.clinic_subtype_id IS NOT NULL
                      AND cs.${PROTO_COL} IS NOT NULL AND cs.${PROTO_COL} <> ''`)
            : `NULL`;

        const dxPrincipalAgg = fsAgg(isPg, 'dp.icd10',
            `FROM ovstdiag dp WHERE dp.vn = ov.vn AND dp.diagtype = '1'`);
        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const icd9Agg = fsAgg(isPg, 'dop.icd9', `FROM doctor_operation dop WHERE dop.vn = ov.vn AND dop.icd9 IS NOT NULL AND dop.icd9 <> ''`);
        const rtxAgg = fsAgg(isPg, 'nr2.nhso_adp_code', `FROM opitemrece or2 JOIN nondrugitems nr2 ON nr2.icode = or2.icode WHERE or2.vn = ov.vn AND nr2.nhso_adp_code LIKE '${CANCER_RTX_PREFIX}%'`);
        const chemoAgg = fsAgg(isPg, 'dg2.name', `FROM opitemrece oc2 JOIN drugitems dg2 ON dg2.icode = oc2.icode WHERE oc2.vn = ov.vn AND CAST(dg2.nhso_adp_type_id AS ${isPg ? 'TEXT' : 'CHAR'}) = '${CANCER_CHEMO_TYPE}'`);
        const badAdpAgg = fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${q(CANCER_BAD_ADP)})`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.sex                                    AS "เพศ",
                ${fsAgeExpr(isPg)}                        AS "อายุ (ปี)",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
                ${yn(hasRtx)}                             AS "f_rtx",
                ${yn(hasChemo)}                           AS "f_chemo",
                ${yn(hasAnyDrug)}                         AS "f_anydrug",
                ${yn(hasDx(CANCER_RTX_CODES.dx))}         AS "f_z510",
                ${yn(hasDx(CANCER_CHEMO_CODES.dx))}       AS "f_z511",
                ${yn(opInDiag(CANCER_RTX_CODES.icd9))}    AS "f_rtx9d",
                ${yn(opInProc(CANCER_RTX_CODES.icd9))}    AS "f_rtx9p",
                ${yn(opInDiag(CANCER_CHEMO_CODES.icd9))}  AS "f_chemo9d",
                ${yn(opInProc(CANCER_CHEMO_CODES.icd9))}  AS "f_chemo9p",
                ${yn(hasAdpCancer)}                       AS "f_adp",
                ${yn(hasOpFee)}                           AS "f_opfee",
                ${visitTypeExpr}                          AS "f_vtype",
                ${opFeeAgg}                               AS "f_opfee_detail",
                ${yn(hasBad)}                             AS "f_bad",
                ${yn(inCancerClinic)}                     AS "f_clinic",
                ${protocolAgg}                            AS "f_protocol",
                ${dxPrincipalAgg}                         AS "Principal Dx (type 1)",
                ${rtxAgg}                                 AS "ADP ฉายแสง (RTX)",
                ${chemoAgg}                               AS "ยาเคมีบำบัด",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${icd9Agg}                                AS "ICD9 ในวิสิต",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 Principal Dx เป็นรหัสมะเร็ง: C ทั้งหมด + D45, D471, D472, D473
                AND EXISTS (
                    SELECT 1 FROM ovstdiag dm
                    WHERE dm.vn = ov.vn AND dm.diagtype = '1' AND ${cancerPrefix}
                )
                -- ลำดับที่ 2 คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 3 สิทธิ UCS / WEL
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL')
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';

        const rows = raw.map(r => {
            const rtx = Y(r.f_rtx), chemo = Y(r.f_chemo);

            // ลำดับที่ 4 — กรณีไหน และรหัสอะไรที่ต้องมี
            let caseNo, caseName, need = [];
            const RTX = CANCER_RTX_CODES, CHE = CANCER_CHEMO_CODES;
            if (rtx && chemo)      { caseNo = 3; caseName = 'กรณี 3 ฉายแสง + เคมีบำบัด'; need = [RTX.dx, CHE.dx, RTX.icd9, CHE.icd9]; }
            else if (rtx)          { caseNo = 1; caseName = 'กรณี 1 ฉายแสง';            need = [RTX.dx, RTX.icd9]; }
            else if (chemo)        { caseNo = 2; caseName = 'กรณี 2 เคมีบำบัด';          need = [CHE.dx, CHE.icd9]; }
            else                   { caseNo = 4; caseName = 'กรณี 4 พบแพทย์อย่างเดียว';  need = []; }

            // อยู่ใน ovstdiag = Tools ลบได้  ·  อยู่ใน doctor_operation = ต้องไปลบในโปรแกรมหลัก
            const inDiag = {};
            const inProc = {};
            inDiag[RTX.dx] = Y(r.f_z510);      inProc[RTX.dx] = false;
            inDiag[CHE.dx] = Y(r.f_z511);      inProc[CHE.dx] = false;
            inDiag[RTX.icd9] = Y(r.f_rtx9d);   inProc[RTX.icd9] = Y(r.f_rtx9p);
            inDiag[CHE.icd9] = Y(r.f_chemo9d); inProc[CHE.icd9] = Y(r.f_chemo9p);
            const present = {};
            CANCER_ALL_EXTRA.forEach(c => { present[c] = inDiag[c] || inProc[c]; });

            const missing = need.filter(c => !present[c]);
            // รหัสที่ไม่ควรมีในกรณีนี้ แต่ดันมีอยู่ — แยกตามที่อยู่ เพราะจัดการได้ไม่เหมือนกัน
            const extra     = CANCER_ALL_EXTRA.filter(c => inDiag[c] && need.indexOf(c) === -1);
            const extraProc = CANCER_ALL_EXTRA.filter(c => !inDiag[c] && inProc[c] && need.indexOf(c) === -1);

            const noAdp = !Y(r.f_adp);
            const bad   = Y(r.f_bad);

            // ค่าบริการผู้ป่วยนอก — ในเวลา/นอกเวลา ตัดสินจาก visit_type ที่เทียบเวลามาแล้ว
            const vtype = String(r.f_vtype || '').trim().toUpperCase();
            const inHours = (vtype === 'I');
            const opFeeCode = inHours ? CANCER_OPFEE_IN : CANCER_OPFEE_OUT;
            // คิดค่าบริการ OP เฉพาะวิสิตที่มี ADP ขึ้นต้น RTX หรือมียา (หรือมีทั้งคู่)
            // วิสิตที่มาพบแพทย์เฉย ๆ ไม่ต้องมีค่าบริการนี้ จึงไม่ติดธงให้
            const opFeeEligible = rtx || Y(r.f_anydrug);
            const noOpFee = opFeeEligible && !Y(r.f_opfee);

            // ลำดับที่ 5 — สถานะคลินิกมะเร็ง
            const proto = r.f_protocol;
            // คอลัมน์นี้มีได้ 3 สถานะเท่านั้น
            //   1. เป็นสมาชิกคลินิกมะเร็งและระบุ clinic_subtype_id แล้ว -> แสดง Protocol (nhso_export_code)
            //   2. ไม่พบใน clinicmember หรือคลินิกไม่ใช่ประเภท 7        -> ยังไม่ลงทะเบียนคลินิกมะเร็ง
            //   3. เป็นสมาชิกแล้วแต่ clinic_subtype_id ว่าง             -> ยังไม่ได้ระบุ Protocol
            const hasProto = !(proto === null || proto === undefined || String(proto).trim() === '');
            let clinicText;
            if (!Y(r.f_clinic))   clinicText = 'ยังไม่ลงทะเบียนคลินิกมะเร็ง';
            else if (hasProto)    clinicText = String(proto).trim();
            else                  clinicText = 'ยังไม่ได้ระบุ Protocol';

            const problems = [];
            if (missing.length)   problems.push('ต้องเพิ่ม ' + missing.join('/'));
            if (extra.length)     problems.push('มีเกินต้องลบ ' + extra.join('/'));
            if (extraProc.length) problems.push('มีเกิน ' + extraProc.join('/') + ' ใน doctor_operation (ลบเองในโปรแกรมหลัก)');
            if (noAdp)          problems.push('ต้องเพิ่ม ADP ' + CANCER_ADP);
            if (noOpFee)        problems.push('ต้องเพิ่มค่าบริการ OP (ADP ' + opFeeCode + ')');
            if (!Y(r.f_clinic)) problems.push('ยังไม่ลงทะเบียนคลินิกมะเร็ง');
            else if (!hasProto) problems.push('ยังไม่ได้ระบุ Protocol');
            if (bad)            problems.push('ต้องตัด ADP ' + CANCER_BAD_ADP.join('/'));

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                // ติดธงให้เลือกได้เมื่อมีอะไรให้ Tools ทำ (เพิ่มที่ขาด หรือ ลบที่เกิน)
                'ต้องเพิ่ม': (missing.length || extra.length || noAdp || noOpFee) ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'เพศ': r['เพศ'],
                'อายุ (ปี)': r['อายุ (ปี)'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'กรณี': caseName,
                'คลินิกมะเร็ง / Protocol': clinicText,
                'ฉายแสง (RTX)': rtx ? 'มี' : 'ไม่มี',
                'เคมีบำบัด': chemo ? 'มี' : 'ไม่มี',
                'Z510': present['Z510'] ? 'มี' : 'ไม่มี',
                'Z511': present['Z511'] ? 'มี' : 'ไม่มี',
                // บอกแหล่งด้วย เพราะที่อยู่ใน doctor_operation ปุ่มลบของ Tools แตะไม่ได้
                'ICD9 9925': !present['9925'] ? 'ไม่มี' : (inDiag['9925'] ? 'มี (ovstdiag)' : 'มี (doctor_operation)'),
                'ICD9 9224': !present['9224'] ? 'ไม่มี' : (inDiag['9224'] ? 'มี (ovstdiag)' : 'มี (doctor_operation)'),
                'ADP CANCER': noAdp ? 'ไม่มี' : 'มี',
                'ช่วงเวลา': (vtype ? vtype + ' ' : '') + (inHours ? 'ในเวลา' : 'นอกเวลา'),
                // 3 สถานะ: มีแล้ว / ยังไม่มีและต้องเพิ่ม / ไม่เข้าเงื่อนไขจึงไม่ต้องมี
                'ค่าบริการ OP 50 บาท': Y(r.f_opfee)
                    ? ('มี · ' + (r.f_opfee_detail || ''))
                    : (opFeeEligible
                        ? ('ไม่มี (ต้องเพิ่ม ADP ' + opFeeCode + ')')
                        : 'ไม่ต้องมี (ไม่มี ADP RTX และไม่มียา)'),
                'Principal Dx (type 1)': r['Principal Dx (type 1)'],
                'ADP ฉายแสง (RTX)': r['ADP ฉายแสง (RTX)'],
                'ยาเคมีบำบัด': r['ยาเคมีบำบัด'],
                'ICD10 ในวิสิต': r['ICD10 ในวิสิต'],
                'ICD9 ในวิสิต': r['ICD9 ในวิสิต'],
                'ADP ที่ต้องตัด': r['ADP ที่ต้องตัด'],
                'ADP code ทั้งหมดในวิสิต': r['ADP code ทั้งหมดในวิสิต']
            };
            // ช่องที่ผิดจริงของแถวนี้ — ขาดก็แดง เกินก็แดง ตามกรณีที่วิสิตนั้นเข้า
            o['_bad'] = [].concat(
                missing.map(c => (c === '9925' || c === '9224') ? 'ICD9 ' + c : c),
                extra.map(c => (c === '9925' || c === '9224') ? 'ICD9 ' + c : c),
                extraProc.map(c => (c === '9925' || c === '9224') ? 'ICD9 ' + c : c),
                noAdp ? ['ADP CANCER'] : [],
                noOpFee ? ['ค่าบริการ OP 50 บาท'] : [],
                clinicText.indexOf('ยังไม่') === 0 ? ['คลินิกมะเร็ง / Protocol'] : [],
                bad ? ['ADP ที่ต้องตัด'] : []);
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;
        const byCase = {};
        rows.forEach(r => { byCase[r['กรณี']] = (byCase[r['กรณี']] || 0) + 1; });

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            caseSummary: Object.keys(byCase).sort().map(k => k + ' ' + byCase[k]).join(' · '),
            protocolSource: canProtocol ? ('clinic_subtype.' + PROTO_COL) : 'ฐานข้อมูลนี้ไม่มีตาราง clinic_subtype'
        });
    } catch (error) {
        console.error('feeschedule-cancer error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// CA CANCER — Tools ปรับข้อมูลให้ตรงกับกรณีของแต่ละวิสิต
// ----------------------------------------------------------------------------
// dxMode เลือกได้ 3 แบบจาก dropdown หน้าจอ
//   add     เพิ่มเฉพาะรหัสที่ขาด (ค่าเริ่มต้น)
//   remove  ลบเฉพาะรหัสที่ไม่ควรมีในกรณีนั้น
//   both    ทำทั้งสองอย่าง
// ADP CANCER ที่ขาดจะถูกเพิ่มในโหมด add และ both
//
// การลบทำเฉพาะใน ovstdiag (ที่เดียวกับที่ Tools เขียนลงไป)
// ไม่แตะ doctor_operation เพราะเป็นบันทึกหัตถการที่ห้องตรวจลงไว้
// ============================================================================
app.post('/api/add-feeschedule-cancer-fix', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns } = cfg;
        const dxMode = ['add', 'remove', 'both'].indexOf(cfg.dxMode) !== -1 ? cfg.dxMode : 'add';
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        // คอลัมน์ที่มีจริงใน opitemrece (แต่ละรุ่นไม่เท่ากัน)
        const colSql = isPg
            ? `SELECT column_name FROM information_schema.columns WHERE table_name = 'opitemrece'`
            : `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'opitemrece'`;
        const colRows = await fsRun(cfg, colSql, isPg ? [] : [database]);
        const oprCols = new Set(colRows.map(r => String(r.column_name || r.COLUMN_NAME).toLowerCase()));

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };
        // DELETE ต้องรู้จำนวนแถวที่ถูกลบ ซึ่งอยู่คนละที่กันในสองไดรเวอร์
        const qDel = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rowCount || 0;
            const [r] = await conn.execute(sql, params || []);
            return r.affectedRows || 0;
        };

        let addedDiag = 0, addedItem = 0, removedDiag = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], removed: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor, pttype FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    // ดูว่าวิสิตนี้เข้ากรณีไหน คำนวณใหม่ฝั่ง server ไม่เชื่อค่าจากหน้าเว็บ
                    const rtxRows = await q(
                        `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                         WHERE o.vn = ${P(1)} AND n.nhso_adp_code LIKE '${CANCER_RTX_PREFIX}%'`, [vn]);
                    const chemoRows = await q(
                        `SELECT 1 AS x FROM opitemrece o JOIN drugitems d ON d.icode = o.icode
                         WHERE o.vn = ${P(1)} AND CAST(d.nhso_adp_type_id AS ${isPg ? 'TEXT' : 'CHAR'}) = '${CANCER_CHEMO_TYPE}'`, [vn]);
                    const rtx = rtxRows.length > 0, chemo = chemoRows.length > 0;

                    let need = [];
                    const RTX = CANCER_RTX_CODES, CHE = CANCER_CHEMO_CODES;
                    if (rtx && chemo) need = [RTX.dx, CHE.dx, RTX.icd9, CHE.icd9];
                    else if (rtx)     need = [RTX.dx, RTX.icd9];
                    else if (chemo)   need = [CHE.dx, CHE.icd9];

                    // ---- เพิ่มรหัสที่ขาด ----
                    if (dxMode === 'add' || dxMode === 'both') {
                        for (const code of need) {
                            const dup = await q(
                                `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, code]);
                            let alsoOp = [];
                            if (!dup.length && (code === '9925' || code === '9224')) {
                                alsoOp = await q(
                                    `SELECT 1 AS x FROM doctor_operation WHERE vn = ${P(1)} AND icd9 = ${P(2)}`, [vn, code]);
                            }
                            if (dup.length || alsoOp.length) { detail.skip.push(code + ' มีอยู่แล้ว'); skipped++; continue; }

                            if (isPg) {
                                const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                                await q(
                                    `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                     VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                    [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                            } else {
                                await q(
                                    `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                     VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                    [v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                            }
                            detail.added.push(code);
                            addedDiag++;
                        }

                        // ---- ลำดับที่ 6 : ADP CANCER ----
                        const dupAdp = await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                             WHERE o.vn = ${P(1)} AND n.nhso_adp_code = ${P(2)}`, [vn, CANCER_ADP]);
                        if (dupAdp.length) { detail.skip.push('ADP ' + CANCER_ADP + ' มีอยู่แล้ว'); skipped++; }
                        else {
                            const items = await q(
                                `SELECT icode, name, price, income FROM nondrugitems
                                 WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y' ORDER BY icode`, [CANCER_ADP]);
                            if (!items.length) {
                                detail.skip.push('ไม่พบรายการ ADP ' + CANCER_ADP + " ที่เปิดใช้งาน (istatus='Y')");
                                skipped++;
                            } else {
                                const it = items[0];
                                const price = Number(it.price || 0);
                                const want = {
                                    hos_guid: newHosGuid(),
                                    vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                                    icode: it.icode, qty: 1, unitprice: price, sum_price: price,
                                    paidst: '02', income: it.income, doctor: v.doctor, staff: v.doctor,
                                    pttype: v.pttype
                                };
                                const cols = Object.keys(want).filter(c => oprCols.has(c));
                                const vals = cols.map(c => want[c]);
                                const marks = cols.map((_, i) => isPg ? `$${i + 1}` : '?').join(',');
                                await q(`INSERT INTO opitemrece (${cols.join(',')}) VALUES (${marks})`, vals);
                                detail.added.push('ADP ' + CANCER_ADP);
                                addedItem++;
                            }
                        }

                        // ---- ค่าบริการผู้ป่วยนอก (ADP 55020 ในเวลา / 55021 นอกเวลา) ----
                        // เพิ่มให้เฉพาะวิสิตที่มี ADP ขึ้นต้น RTX หรือมียา หรือมีทั้งคู่
                        // ตรวจซ้ำฝั่ง server ไม่เชื่อค่าที่ส่งมาจากหน้าเว็บ
                        const drugRows = await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN drugitems d ON d.icode = o.icode
                             WHERE o.vn = ${P(1)}`, [vn]);
                        const hasDrug = drugRows.length > 0;
                        const dupFee = (rtx || hasDrug) ? await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                             WHERE o.vn = ${P(1)} AND n.nhso_adp_code IN (${P(2)}, ${P(3)})`,
                            [vn, CANCER_OPFEE_IN, CANCER_OPFEE_OUT]) : [];
                        if (!rtx && !hasDrug) {
                            detail.skip.push('ไม่เข้าเงื่อนไขค่าบริการ OP — วิสิตนี้ไม่มี ADP ขึ้นต้น RTX และไม่มียา');
                            skipped++;
                        }
                        else if (dupFee.length) { detail.skip.push('มีค่าบริการ OP อยู่แล้ว'); skipped++; }
                        else {
                            // ในเวลา/นอกเวลา ดูจากตาราง visit_type เทียบกับเวลารับบริการของวิสิต
                            const vt = await q(
                                `SELECT visit_type FROM visit_type
                                 WHERE ${P(1)} BETWEEN time_range_begin AND time_range_end
                                 ORDER BY visit_type LIMIT 1`, [v.vsttime]);
                            const vtype = vt.length ? String(vt[0].visit_type || '').trim().toUpperCase() : '';
                            const feeCode = (vtype === 'I') ? CANCER_OPFEE_IN : CANCER_OPFEE_OUT;

                            // เอารายการราคา 50 บาทของรหัสนั้นก่อน ไม่มีค่อยเอาตัวที่ราคาใกล้ 50 ที่สุด
                            // เผื่อบางรายการไม่ได้ตั้งสถานะไว้ จึงลองแบบไม่กรอง istatus เป็นทางสำรอง
                            let feeItems = await q(
                                `SELECT icode, name, price, income FROM nondrugitems
                                 WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y'
                                 ORDER BY ABS(price - ${CANCER_OPFEE_PRICE}), icode`, [feeCode]);
                            if (!feeItems.length) {
                                feeItems = await q(
                                    `SELECT icode, name, price, income FROM nondrugitems
                                     WHERE nhso_adp_code = ${P(1)}
                                     ORDER BY ABS(price - ${CANCER_OPFEE_PRICE}), icode`, [feeCode]);
                            }
                            if (!feeItems.length) {
                                detail.skip.push('ไม่พบรายการค่าบริการที่ผูก ADP ' + feeCode + ' ในตาราง nondrugitems');
                                skipped++;
                            } else {
                                const fi = feeItems[0];
                                const fprice = Number(fi.price || 0);
                                const wantFee = {
                                    hos_guid: newHosGuid(),
                                    vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                                    icode: fi.icode, qty: 1, unitprice: fprice, sum_price: fprice,
                                    paidst: '02', income: fi.income, doctor: v.doctor, staff: v.doctor,
                                    pttype: v.pttype
                                };
                                const fcols = Object.keys(wantFee).filter(c => oprCols.has(c));
                                const fvals = fcols.map(c => wantFee[c]);
                                const fmarks = fcols.map((_, i) => isPg ? '$' + (i + 1) : '?').join(',');
                                await q(`INSERT INTO opitemrece (${fcols.join(',')}) VALUES (${fmarks})`, fvals);
                                detail.added.push('ค่าบริการ OP ADP ' + feeCode + ' (' + fprice + ' บาท)');
                                addedItem++;
                            }
                        }
                    }

                    // ---- ลบรหัสที่ไม่ควรมีในกรณีนี้ ----
                    if (dxMode === 'remove' || dxMode === 'both') {
                        const extra = CANCER_ALL_EXTRA.filter(c => need.indexOf(c) === -1);
                        for (const code of extra) {
                            const n = await qDel(
                                `DELETE FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, code]);
                            if (n > 0) { detail.removed.push(code); removedDiag += n; }
                        }
                    }
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({
            success: true,
            addedDiag, addedItem, removedDiag, skipped, failed, errors, results,
            diagNoun: 'วินิจฉัย/ICD9 ของกองทุนมะเร็ง',
            itemNoun: 'ADP ' + CANCER_ADP,
            mode: dxMode
        });
    } catch (error) {
        console.error('add-feeschedule-cancer-fix error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// Fee Schedule — กองทุนบริการประคับประคอง (Palliative care)
// ----------------------------------------------------------------------------
// เงื่อนไขชุดใหม่ตามที่ผู้ใช้แจ้งเมื่อ 3 พ.ย. 2569 — ไล่ตรวจตามลำดับ
//   ฐาน        สิทธิ UCS/WEL + คนไทย (patient.nationality = '99')
//   ลำดับที่ 1  ต้องมีค่าใช้จ่าย ADP Cons01 และ Eva001 ครบทั้งคู่
//               มีตัวใดตัวหนึ่งก็ดึงมาแสดง แล้วให้ Tools เติมตัวที่ขาด
//   ลำดับที่ 2  ต้องมีวินิจฉัย Z515 และ Z718 ครบทั้งคู่ — ขาดตัวไหน Tools เติมให้
//   ลำดับที่ 3  มีค่าใช้จ่าย ADP 52321 -> Tools เปลี่ยนรหัสเป็น PALOC ให้
//               และต้องมี ICD9 9396 ด้วย ถ้าไม่มี Tools เติมให้
//   ลำดับที่ 4  มีค่าใช้จ่าย ADP 55811 หรือ 55812 -> Tools เปลี่ยนรหัสเป็น PALDS ให้
//               และต้องมี ICD9 9357 หรือ 9356 ถ้าไม่มีทั้งคู่ Tools เติม 9357 ให้
//   ลำดับที่ 5  ต้องมีค่าใช้จ่าย ADP 30001 ถ้าไม่มี Tools เติมให้
//               และรายการนี้ต้องมีข้อมูล LMP มาแสดงในแฟ้ม ADP
//               อ่านจาก opdscreen.lmp_date ของวิสิตนั้น ถ้าว่างให้ระบุวันที่ผ่าน Tools ได้
//   ลำดับที่ 6  ยา MORPHINE — drugitems.nhso_adp_code ตั้งแต่ M0001 ถึง M0015
//               แสดงในคอลัมน์ว่า มี / ไม่มี (เป็นข้อมูลประกอบ ไม่ตัดสินความสมบูรณ์)
//   ลำดับที่ 7  ต้องไม่มี ADP WALKIN / ER-EXT — ถ้ามี Tools ตัดออกให้
//
// ฐานกับลำดับ 1 เป็นเงื่อนไขคัดกรอง (ลำดับ 1 ขอแค่มีตัวใดตัวหนึ่งก็ถูกดึงมา)
// ลำดับ 1-7 เป็นผลตรวจที่ติดธงไว้ให้จัดการ
// ============================================================================
const PAL_ADP_PAIR = ['Cons01', 'Eva001'];        // ลำดับที่ 1 ต้องมีครบทั้งคู่
const PAL_DX_PAIR  = ['Z515', 'Z718'];            // ลำดับที่ 2 ต้องมีครบทั้งคู่
const PAL_REQ_ADP  = '30001';                     // ลำดับที่ 5 ต้องมี
const PAL_LMP_COL  = 'lmp_date';                  // ลำดับที่ 5 แหล่งข้อมูล LMP ใน opdscreen
const PAL_BAD_ADP  = ['WALKIN', 'ER-EXT'];        // ลำดับที่ 7 ต้องไม่มี

// ลำดับที่ 6 — ยา MORPHINE ผูกไว้ที่ drugitems.nhso_adp_code M0001 ถึง M0015
const PAL_MORPHINE = (function () {
    const out = [];
    for (let i = 1; i <= 15; i++) out.push('M' + ('000' + i).slice(-4));
    return out;
})();

// ลำดับที่ 3-4 — พบรหัสเดิมแล้วเปลี่ยนเป็นรหัสใหม่ และต้องมี ICD9 คู่กัน
//   from    : รหัสเดิมที่ถ้าพบแล้วต้องเปลี่ยน
//   to      : รหัสใหม่ที่จะเปลี่ยนไปเป็น
//   icd9    : ICD9 ที่ยอมรับ (มีตัวใดตัวหนึ่งก็ผ่าน)
//   addIcd9 : ตัวที่ Tools จะเติมให้เมื่อไม่มีเลย
const PAL_CONV_RULES = [
    { seq: 3, from: ['52321'],          to: 'PALOC', icd9: ['9396'],         addIcd9: '9396' },
    { seq: 4, from: ['55811', '55812'], to: 'PALDS', icd9: ['9357', '9356'], addIcd9: '9357' }
];

const palConvAdpLabel = (r) => 'ADP ' + r.from.join('/') + ' → ' + r.to;
const palConvIcdLabel = (r) => 'ICD9 ' + r.icd9.join(' หรือ ') + ' (ลำดับ ' + r.seq + ')';

app.post('/api/get-feeschedule-palliative', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';
        const q = (list) => list.map(c => `'${c}'`).join(',');
        const yn = (expr) => `CASE WHEN ${expr} THEN 'Y' ELSE 'N' END`;

        // ลำดับที่ 5 — ฐานข้อมูลบางรุ่นอาจไม่มีคอลัมน์นี้ ต้องเช็คก่อนจะได้ไม่พังทั้งเมนู
        const hasLmp = await fsHasColumn(cfg, 'opdscreen', PAL_LMP_COL);

        const hasAdp = (codes) => `EXISTS (
                    SELECT 1 FROM opitemrece oa JOIN nondrugitems na ON na.icode = oa.icode
                    WHERE oa.vn = ov.vn AND na.nhso_adp_code IN (${q(codes)}))`;
        const hasDrug = (codes) => `EXISTS (
                    SELECT 1 FROM opitemrece og JOIN drugitems dg ON dg.icode = og.icode
                    WHERE og.vn = ov.vn AND dg.nhso_adp_code IN (${q(codes)}))`;
        const hasDx = (code) => `EXISTS (SELECT 1 FROM ovstdiag dd WHERE dd.vn = ov.vn AND dd.icd10 = '${code}')`;
        // ICD9 อ่านทั้งสองที่ตามที่โปรแกรมนี้ใช้อยู่
        const hasIcd9 = (codes) => `(EXISTS (SELECT 1 FROM doctor_operation dq WHERE dq.vn = ov.vn AND dq.icd9 IN (${q(codes)}))
                                    OR EXISTS (SELECT 1 FROM ovstdiag dv WHERE dv.vn = ov.vn AND dv.icd10 IN (${q(codes)})))`;

        const flagCols = []
            .concat(PAL_ADP_PAIR.map((c, i) => `                ${yn(hasAdp([c]))} AS "f_adp${i}",`))
            .concat(PAL_DX_PAIR.map((c, i)  => `                ${yn(hasDx(c))}    AS "f_dx${i}",`))
            .concat(PAL_CONV_RULES.map((r, i) => [
                `                ${yn(hasAdp(r.from))}    AS "f_cold${i}",`,
                `                ${yn(hasAdp([r.to]))}    AS "f_cnew${i}",`,
                `                ${yn(hasIcd9(r.icd9))}   AS "f_cicd${i}",`
            ].join('\n')))
            .join('\n');

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        const icd9Agg = fsAgg(isPg, 'dop.icd9', `FROM doctor_operation dop WHERE dop.vn = ov.vn AND dop.icd9 IS NOT NULL AND dop.icd9 <> ''`);
        const badAdpAgg = fsAgg(isPg, 'nx.nhso_adp_code', `FROM opitemrece ox JOIN nondrugitems nx ON nx.icode = ox.icode WHERE ox.vn = ov.vn AND nx.nhso_adp_code IN (${q(PAL_BAD_ADP)})`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);
        // ลำดับที่ 5 — LMP เอาค่าล่าสุดของวิสิตนั้น (หนึ่งวิสิตอาจคัดกรองหลายรอบ)
        const lmpExpr = hasLmp
            ? `(SELECT MAX(os.${PAL_LMP_COL}) FROM opdscreen os WHERE os.vn = ov.vn)`
            : `NULL`;

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ptt.hipdata_code                          AS "hipdata_code",
${flagCols}
                ${yn(hasAdp([PAL_REQ_ADP]))}              AS "f_req",
                ${yn(hasDrug(PAL_MORPHINE))}              AS "f_mor",
                ${yn(hasAdp(PAL_BAD_ADP))}                AS "f_bad",
                ${lmpExpr}                                AS "วันที่ LMP (opdscreen)",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${icd9Agg}                                AS "ICD9 ในวิสิต",
                ${badAdpAgg}                              AS "ADP ที่ต้องตัด",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต"
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ฐาน: สิทธิ UCS / WEL
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL')
                )
                -- ฐาน: คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 1 ต้องมี ADP Cons01 หรือ Eva001 อย่างน้อยหนึ่งตัว
                AND ${hasAdp(PAL_ADP_PAIR)}
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));
        const Y = (v) => String(v === undefined || v === null ? 'N' : v).toUpperCase() === 'Y';
        const blank = (v) => v === undefined || v === null || String(v).trim() === '';

        const rows = raw.map(r => {
            // ลำดับที่ 1 — ADP ที่ยังขาดในคู่
            const missAdp = PAL_ADP_PAIR.filter((c, i) => !Y(r['f_adp' + i]));
            // ลำดับที่ 2 — วินิจฉัยที่ยังขาดในคู่
            const missDx  = PAL_DX_PAIR.filter((c, i) => !Y(r['f_dx' + i]));

            // ลำดับที่ 3-4 — พบรหัสเดิม = ต้องเปลี่ยน, มีรหัสเดิมหรือใหม่ = ต้องมี ICD9 คู่กัน
            const conv = PAL_CONV_RULES.map((rule, i) => {
                const old = Y(r['f_cold' + i]);
                const nw  = Y(r['f_cnew' + i]);
                const icd = Y(r['f_cicd' + i]);
                return { rule, old, nw, icd, active: old || nw, needChange: old, needIcd: (old || nw) && !icd };
            });

            // ลำดับที่ 5 — ต้องมี ADP 30001 และต้องมีค่า LMP
            const missReq = !Y(r.f_req);
            const noLmp   = blank(r['วันที่ LMP (opdscreen)']);

            const bad = Y(r.f_bad);

            const problems = [];
            if (missAdp.length) problems.push('ต้องเพิ่ม ADP ' + missAdp.join('/'));
            if (missDx.length)  problems.push('ต้องเพิ่มวินิจฉัย ' + missDx.join('/'));
            conv.forEach(c => {
                if (c.needChange) problems.push('ต้องเปลี่ยน ADP ' + c.rule.from.join('/') + ' เป็น ' + c.rule.to);
                if (c.needIcd)    problems.push('ต้องเพิ่ม ICD9 ' + c.rule.addIcd9 + ' (เพราะมี ' +
                                                (c.old ? 'ADP ' + c.rule.from.join('/') : 'ADP ' + c.rule.to) + ')');
            });
            if (missReq) problems.push('ต้องเพิ่ม ADP ' + PAL_REQ_ADP);
            if (noLmp)   problems.push(hasLmp ? 'ต้องระบุ LMP (opdscreen.' + PAL_LMP_COL + ')'
                                              : 'ฐานข้อมูลนี้ไม่มีคอลัมน์ opdscreen.' + PAL_LMP_COL);

            if (bad) problems.push('ต้องตัด ADP ' + PAL_BAD_ADP.join('/'));

            // ติ๊กช่อง "เพิ่ม" ได้เมื่อมีอะไรให้ Tools ทำ (LMP ต้องกรอกวันที่เอง จึงนับรวมด้วย)
            const canAdd = missAdp.length > 0 || missDx.length > 0 || missReq || noLmp ||
                           conv.some(c => c.needChange || c.needIcd);

            const o = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'], 'VN': r['VN'],
                'สถานะ': problems.length ? 'ไม่สมบูรณ์' : 'สมบูรณ์',
                'สิ่งที่ต้องแก้': problems.join(' · ') || '-',
                'ต้องเพิ่ม': canAdd ? 'Y' : 'N',
                'ต้องตัด': bad ? 'Y' : 'N',
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ']
            };
            PAL_ADP_PAIR.forEach((c, i) => { o['ADP ' + c] = Y(r['f_adp' + i]) ? 'มี' : 'ไม่มี'; });
            PAL_DX_PAIR.forEach((c, i)  => { o['วินิจฉัย ' + c] = Y(r['f_dx' + i]) ? 'มี' : 'ไม่มี'; });
            conv.forEach(c => {
                o[palConvAdpLabel(c.rule)] = !c.active ? 'ไม่ต้องตรวจ'
                    : (c.needChange ? 'ต้องเปลี่ยนเป็น ' + c.rule.to : 'เปลี่ยนแล้ว');
                o[palConvIcdLabel(c.rule)] = !c.active ? 'ไม่ต้องตรวจ' : (c.icd ? 'มี' : 'ไม่มี');
            });
            o['ADP ' + PAL_REQ_ADP] = missReq ? 'ไม่มี' : 'มี';
            o['วันที่ LMP (opdscreen)'] = noLmp ? (hasLmp ? 'ไม่มี' : 'ไม่มีคอลัมน์นี้') : r['วันที่ LMP (opdscreen)'];
            o['ยา MORPHINE (M0001-M0015)'] = Y(r.f_mor) ? 'มี' : 'ไม่มี';
            o['ICD10 ในวิสิต'] = r['ICD10 ในวิสิต'];
            o['ICD9 ในวิสิต'] = r['ICD9 ในวิสิต'];
            o['ADP ที่ต้องตัด'] = r['ADP ที่ต้องตัด'];
            o['ADP code ทั้งหมดในวิสิต'] = r['ADP code ทั้งหมดในวิสิต'];

            // ช่องที่ต้องระบายแดงบนหน้าจอ
            o['_bad'] = [].concat(
                missAdp.map(c => 'ADP ' + c),
                missDx.map(c => 'วินิจฉัย ' + c),
                conv.filter(c => c.needChange).map(c => palConvAdpLabel(c.rule)),
                conv.filter(c => c.needIcd).map(c => palConvIcdLabel(c.rule)),
                missReq ? ['ADP ' + PAL_REQ_ADP] : [],
                noLmp ? ['วันที่ LMP (opdscreen)'] : [],
                bad ? ['ADP ที่ต้องตัด'] : []);
            return o;
        });

        const needFix    = rows.filter(r => r['ต้องเพิ่ม'] === 'Y').length;
        const needCut    = rows.filter(r => r['ต้องตัด'] === 'Y').length;
        const incomplete = rows.filter(r => r['สถานะ'] === 'ไม่สมบูรณ์').length;
        const noLmpCount = rows.filter(r => r['วันที่ LMP (opdscreen)'] === 'ไม่มี').length;

        res.json({
            success: true, data: rows, count: rows.length,
            needFix, needCut, incomplete, cuttable: !!needCut,
            noLmp: noLmpCount,
            lmpSource: hasLmp ? ('opdscreen.' + PAL_LMP_COL) : 'ไม่พบคอลัมน์ในฐานข้อมูลนี้',
            pttypeUsed: 'UCS/WEL'
        });
    } catch (error) {
        console.error('feeschedule-palliative error:', error);
        res.json({ success: false, error: error.message });
    }
});


// ============================================================================
// ประคับประคอง — Tools ทำให้วิสิตที่เลือกตามลำดับ 1-5
//   ลำดับ 1  ADP Cons01 / Eva001 ที่ขาด           -> เพิ่มลง opitemrece
//   ลำดับ 2  วินิจฉัย Z515 / Z718 ที่ขาด           -> เพิ่มลง ovstdiag
//   ลำดับ 3  พบ ADP 52321           -> เปลี่ยน icode เป็นรายการของ PALOC
//            และถ้าไม่มี ICD9 9396           -> เพิ่มลง ovstdiag
//   ลำดับ 4  พบ ADP 55811 / 55812   -> เปลี่ยน icode เป็นรายการของ PALDS
//            และถ้าไม่มี ICD9 9357 หรือ 9356 -> เพิ่ม 9357 ลง ovstdiag
//   ลำดับ 5  ADP 30001 ที่ขาด                     -> เพิ่มลง opitemrece
//            ส่วน LMP ต้องกรอกวันที่เอง ใช้ปุ่มบันทึก LMP แยก
// คำนวณใหม่ฝั่ง server ทุกครั้ง ไม่เชื่อค่าที่ส่งมาจากหน้าเว็บ
// เช็คซ้ำก่อนเขียนทุกรายการ ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-palliative-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns } = cfg;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const colSql = isPg
            ? `SELECT column_name FROM information_schema.columns WHERE table_name = 'opitemrece'`
            : `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'opitemrece'`;
        const colRows = await fsRun(cfg, colSql, isPg ? [] : [database]);
        const oprCols = new Set(colRows.map(r => String(r.column_name || r.COLUMN_NAME).toLowerCase()));

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };
        const qn = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rowCount || 0;
            const [r] = await conn.execute(sql, params || []);
            return r.affectedRows || 0;
        };

        let addedDiag = 0, addedItem = 0, changedItem = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], diag: [], item: [], chg: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor, pttype FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    // ---- ใส่วินิจฉัย/ICD9 ลง ovstdiag ----
                    const addDx = async (code, what) => {
                        const dup = await q(
                            `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, code]);
                        let alsoOp = [];
                        if (!dup.length) {
                            alsoOp = await q(
                                `SELECT 1 AS x FROM doctor_operation WHERE vn = ${P(1)} AND icd9 = ${P(2)}`, [vn, code]);
                        }
                        if (dup.length || alsoOp.length) { detail.skip.push(what + ' ' + code + ' มีอยู่แล้ว'); skipped++; return; }

                        if (isPg) {
                            const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        } else {
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                [v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        }
                        detail.diag.push(code);
                        detail.added.push(what + ' ' + code);
                        addedDiag++;
                    };

                    // ---- ใส่ค่าใช้จ่าย ADP ลง opitemrece (เอาเฉพาะรายการที่เปิดใช้งาน) ----
                    const addAdp = async (code) => {
                        const dupI = await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                             WHERE o.vn = ${P(1)} AND n.nhso_adp_code = ${P(2)}`, [vn, code]);
                        if (dupI.length) { detail.skip.push('ADP ' + code + ' มีอยู่แล้ว'); skipped++; return; }

                        const items = await q(
                            `SELECT icode, name, price, income FROM nondrugitems
                             WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y' ORDER BY icode`, [code]);
                        if (!items.length) {
                            detail.skip.push(`ไม่พบรายการ ADP ${code} ที่เปิดใช้งาน (istatus='Y')`);
                            skipped++;
                            return;
                        }
                        const it = items[0];
                        const price = Number(it.price || 0);
                        const want = {
                            hos_guid: newHosGuid(),
                            vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                            icode: it.icode, qty: 1, unitprice: price, sum_price: price,
                            paidst: '02', income: it.income, doctor: v.doctor, staff: v.doctor,
                            pttype: v.pttype
                        };
                        const cols = Object.keys(want).filter(c => oprCols.has(c));
                        const vals = cols.map(c => want[c]);
                        const marks = cols.map((_, i) => isPg ? `$${i + 1}` : '?').join(',');
                        await q(`INSERT INTO opitemrece (${cols.join(',')}) VALUES (${marks})`, vals);
                        detail.item.push('ADP ' + code + ' icode ' + it.icode + ' ราคา ' + price);
                        detail.added.push('ADP ' + code + ' ลง opitemrece');
                        addedItem++;
                    };

                    // ---- เปลี่ยนรหัสค่าใช้จ่ายจากรหัสเดิมเป็นรหัสใหม่ (ลำดับ 3-4) ----
                    // เปลี่ยนที่ icode ของ opitemrece ให้ชี้ไปรายการของรหัสใหม่
                    // จำนวนกับราคาที่คีย์ไว้คงเดิม เปลี่ยนแค่ว่ารายการนี้คือรหัสอะไร
                    const convAdp = async (rule) => {
                        const fromMarks = rule.from.map((_, i) => P(i + 2)).join(',');
                        const hit = await q(
                            `SELECT DISTINCT n.nhso_adp_code AS code
                               FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                              WHERE o.vn = ${P(1)} AND n.nhso_adp_code IN (${fromMarks})`,
                            [vn].concat(rule.from));
                        if (!hit.length) return false;   // ไม่มีรหัสเดิม ไม่ต้องเปลี่ยน

                        const tgt = await q(
                            `SELECT icode, income FROM nondrugitems
                              WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y' ORDER BY icode`, [rule.to]);
                        if (!tgt.length) {
                            detail.skip.push(`ยังไม่มีรายการ ADP ${rule.to} ที่เปิดใช้งาน จึงเปลี่ยนรหัสให้ไม่ได้`);
                            skipped++;
                            return true;
                        }
                        const to = tgt[0];
                        // เขียน income ของรายการใหม่ตามไปด้วย ให้หมวดค่าใช้จ่ายตรงกับรายการที่เปลี่ยนเป็น
                        const setIncome = (oprCols.has('income') && to.income !== null && to.income !== undefined
                                           && String(to.income) !== '');
                        const n = await qn(
                            `UPDATE opitemrece SET icode = ${P(1)}${setIncome ? `, income = ${P(2)}` : ''}
                              WHERE vn = ${P(setIncome ? 3 : 2)}
                                AND icode IN (SELECT icode FROM nondrugitems
                                               WHERE nhso_adp_code IN (${rule.from.map((_, i) => P((setIncome ? 4 : 3) + i)).join(',')}))`,
                            (setIncome ? [to.icode, to.income, vn] : [to.icode, vn]).concat(rule.from));
                        if (n) {
                            const names = hit.map(x => String(x.code || x.CODE).trim()).join('/');
                            detail.chg.push('เปลี่ยน ADP ' + names + ' เป็น ' + rule.to + ' ' + n + ' รายการ');
                            detail.added.push('เปลี่ยน ADP ' + names + ' เป็น ' + rule.to);
                            changedItem += n;
                        }
                        return true;
                    };

                    // ลำดับที่ 1 — ADP ที่ต้องมีครบคู่
                    for (const code of PAL_ADP_PAIR) await addAdp(code);
                    // ลำดับที่ 2 — วินิจฉัยที่ต้องมีครบคู่
                    for (const code of PAL_DX_PAIR) await addDx(code, 'วินิจฉัย');

                    // ลำดับที่ 3-4 — เปลี่ยนรหัสแล้วเติม ICD9 ที่คู่กัน
                    for (const rule of PAL_CONV_RULES) {
                        const hadOld = await convAdp(rule);
                        // ตรวจรหัสใหม่ด้วย เพราะวิสิตที่เปลี่ยนไปแล้วก็ยังต้องมี ICD9 คู่กัน
                        const hasNew = await q(
                            `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                              WHERE o.vn = ${P(1)} AND n.nhso_adp_code = ${P(2)}`, [vn, rule.to]);
                        if (!hadOld && !hasNew.length) {
                            detail.skip.push('ไม่มี ADP ' + rule.from.join('/') + ' หรือ ' + rule.to + ' จึงไม่ต้องตรวจ ICD9');
                            continue;
                        }
                        // ICD9 อ่านทั้งสองที่ตามที่โปรแกรมนี้ใช้อยู่ มีตัวใดตัวหนึ่งก็ผ่าน
                        const icdMarks = rule.icd9.map((_, i) => P(i + 2)).join(',');
                        let hitIcd = await q(
                            `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 IN (${icdMarks})`,
                            [vn].concat(rule.icd9));
                        if (!hitIcd.length) {
                            hitIcd = await q(
                                `SELECT 1 AS x FROM doctor_operation WHERE vn = ${P(1)} AND icd9 IN (${icdMarks})`,
                                [vn].concat(rule.icd9));
                        }
                        if (hitIcd.length) {
                            detail.skip.push('ICD9 ' + rule.icd9.join('/') + ' มีอยู่แล้ว');
                            skipped++;
                        } else {
                            await addDx(rule.addIcd9, 'ICD9');
                        }
                    }

                    // ลำดับที่ 5 — ADP 30001 ส่วน LMP ต้องกรอกวันที่เอง
                    await addAdp(PAL_REQ_ADP);
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({
            success: true,
            addedDiag, addedItem, changedItem, skipped, failed, errors, results,
            diagNoun: 'วินิจฉัย Z515/Z718 และ ICD9 ตามลำดับ 3-4',
            itemNoun: 'ADP Cons01/Eva001/' + PAL_REQ_ADP,
            changeNoun: 'เปลี่ยนรหัส ADP 52321→PALOC และ 55811/55812→PALDS'
        });
    } catch (error) {
        console.error('add-feeschedule-palliative-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});


// ============================================================================
// ประคับประคอง ลำดับที่ 5 — บันทึก LMP ให้วิสิตที่เลือก
// ----------------------------------------------------------------------------
// ผู้ใช้ระบุวันที่หนึ่งค่า แล้วอัพเดท opdscreen.lmp_date ของทุก vn ที่เลือก
// วิสิตที่ยังไม่มีระเบียน opdscreen จะข้ามไป เพราะต้องคัดกรองในโปรแกรมก่อน
// ============================================================================
app.post('/api/update-feeschedule-palliative-lmp', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns, lmpDate } = cfg;
        // ติ๊ก "ใช้วันที่รับบริการ" = ไม่ได้ส่งวันที่มา ให้ไปอ่าน ovst.vstdate ของแต่ละวิสิตเอง
        const useVisitDate = cfg.useVisitDate === true || cfg.useVisitDate === 'true';
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });
        if (!useVisitDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(lmpDate || ''))) {
            return res.json({ success: false, error: 'รูปแบบวันที่ไม่ถูกต้อง ต้องเป็น ปปปป-ดด-วว' });
        }
        if (!await fsHasColumn(cfg, 'opdscreen', PAL_LMP_COL)) {
            return res.json({ success: false, error: 'ฐานข้อมูลนี้ไม่มีคอลัมน์ opdscreen.' + PAL_LMP_COL });
        }

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const qn = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rowCount || 0;
            const [r] = await conn.execute(sql, params || []);
            return r.affectedRows || 0;
        };

        let updated = 0, updatedRows = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        const dateByVn = {};

        try {
            // โหมดใช้วันที่รับบริการ: ดึง ovst.vstdate ของทุกวิสิตที่เลือกมาในคำสั่งเดียว
            // แล้วค่อยไล่อัพเดททีละวิสิตเหมือนเดิม จะได้รายงานผลรายวิสิตได้ตามปกติ
            // ต้องอยู่ใน try ที่มี finally ปิดการเชื่อมต่อ ไม่งั้นถ้าคิวรี่นี้พังจะทิ้ง connection ค้างไว้
            if (useVisitDate) {
                const marks = vns.map((_, i) => P(i + 1)).join(',');
                const sql = `SELECT vn, vstdate FROM ovst WHERE vn IN (${marks})`;
                const rows = isPg
                    ? (await conn.query(sql, vns)).rows
                    : (await conn.execute(sql, vns))[0];
                // ปกติ pg/mysql ของโปรเจกต์นี้ตั้งให้คืนวันที่เป็นข้อความดิบอยู่แล้ว
                // แต่ถ้าวันไหนมันคืนมาเป็น Date ขึ้นมา ห้ามใช้ toISOString เด็ดขาด
                // เพราะไทยเป็น UTC+7 เที่ยงคืนตามเครื่องจะกลายเป็นเมื่อวานตอน 17:00Z
                // แล้ว LMP จะถูกบันทึกถอยไป 1 วันทุกราย
                const toYmd = (d) => {
                    if (d == null || d === '') return '';
                    if (d instanceof Date) {
                        const p = n => String(n).padStart(2, '0');
                        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
                    }
                    return String(d).slice(0, 10);
                };
                rows.forEach(r => {
                    const v = String(r.vn == null ? '' : r.vn);
                    const ymd = toYmd(r.vstdate);
                    if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return;
                    dateByVn[v] = ymd;
                });
            }

            for (const vn of vns) {
                const detail = { vn: vn, added: [], skip: [], error: null };
                try {
                    const useDate = useVisitDate ? dateByVn[String(vn)] : lmpDate;
                    if (!useDate) {
                        skipped++;
                        detail.skip.push('ไม่พบวันที่รับบริการของวิสิตนี้ใน ovst');
                        results.push(detail);
                        continue;
                    }
                    const n = await qn(
                        `UPDATE opdscreen SET ${PAL_LMP_COL} = ${P(1)} WHERE vn = ${P(2)}`, [useDate, vn]);
                    if (n) {
                        updated++; updatedRows += n;
                        detail.added.push('บันทึก LMP = ' + useDate);
                    } else {
                        skipped++;
                        detail.skip.push('ไม่พบระเบียน opdscreen ของวิสิตนี้ (ต้องคัดกรองในโปรแกรมก่อน)');
                    }
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, updated, updatedRows, deleted: updated, removedRows: updatedRows,
                   skipped, failed, errors, results });
    } catch (error) {
        console.error('update-feeschedule-palliative-lmp error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// Fee Schedule — กองทุนฟอกเลือดด้วยเครื่องไตเทียม (HD)
// ----------------------------------------------------------------------------
// ฐาน (ลำดับที่ 1-3): สิทธิ UCS/WEL + คนไทย + มีค่าใช้จ่าย ADP HD0001-HD0005 อย่างน้อยหนึ่งตัว
// แล้วตรวจต่อทีละเงื่อนไข (ใช้เฉพาะเมื่อมี ADP code ตัวนั้นในวิสิต)
//   HD0001 -> ต้องมี ADP 4905 และ ICD9 3895
//   HD0002 -> ต้องมี ICD9 3927
//   HD0003 -> ต้องมี ICD9 3993
//   HD0004 -> ต้องมี ICD9 3895
//   HD0005 -> ต้องมี ICD9 3950
// SQL คืนมาเป็นธง Y/N แล้วค่อยประกอบข้อความ "สิ่งที่ขาด" ฝั่ง JS
// จะได้ไม่ต้องเขียน CASE ซ้อนยาว ๆ ที่เขียนต่างกันระหว่าง MySQL กับ PostgreSQL
// ============================================================================
const HD_RULES = [
    { hd: 'HD0001', adp: '4905', icd9: '3895' },
    { hd: 'HD0002', adp: null,   icd9: '3927' },
    { hd: 'HD0003', adp: null,   icd9: '3993' },
    { hd: 'HD0004', adp: null,   icd9: '3895' },
    { hd: 'HD0005', adp: null,   icd9: '3950' }
];

app.post('/api/get-feeschedule-hd', async (req, res) => {
    try {
        const cfg = req.body;
        const { dateFrom, dateTo } = cfg;
        const isPg = cfg.type === 'postgresql';
        const ph = (n) => isPg ? `$${n}` : '?';

        const yn = (cond) => `CASE WHEN ${cond} THEN 'Y' ELSE 'N' END`;
        const hasAdp = (code) => `EXISTS (SELECT 1 FROM opitemrece oa JOIN nondrugitems na ON na.icode = oa.icode
                                          WHERE oa.vn = ov.vn AND na.nhso_adp_code = '${code}')`;
        // ICD9 ของเมนูนี้อ่านจาก ovstdiag.icd10 ที่เดียว — ที่เดียวกับที่ตัวเพิ่มข้อมูลเขียนลงไป
        const hasIcd9 = (code) => `EXISTS (SELECT 1 FROM ovstdiag dv WHERE dv.vn = ov.vn AND dv.icd10 = '${code}')`;

        // ธงของทุก ADP/ICD9 ที่เกี่ยวข้อง (ไม่ซ้ำ)
        const adpCodes = ['HD0001','HD0002','HD0003','HD0004','HD0005','4905'];
        const icd9Codes = ['3895','3927','3993','3950'];

        const flagCols = adpCodes.map(c => `${yn(hasAdp(c))} AS "adp_${c}"`)
            .concat(icd9Codes.map(c => `${yn(hasIcd9(c))} AS "icd9_${c}"`))
            .join(',\n                ');

        const dxAgg = fsAgg(isPg, 'd2.icd10', `FROM ovstdiag d2 WHERE d2.vn = ov.vn`);
        // แสดงเฉพาะรหัส ICD9 ที่เกี่ยวกับ 5 เงื่อนไข อ่านจาก ovstdiag.icd10 ที่เดียวกับตัวตรวจ
        const icd9Agg = fsAgg(isPg, 'dv2.icd10',
            `FROM ovstdiag dv2 WHERE dv2.vn = ov.vn AND dv2.icd10 IN ('3895','3927','3993','3950')`);
        const adpAllAgg = fsAgg(isPg, 'n4.nhso_adp_code', `FROM opitemrece o4 JOIN nondrugitems n4 ON n4.icode = o4.icode WHERE o4.vn = ov.vn AND n4.nhso_adp_code IS NOT NULL AND n4.nhso_adp_code <> ''`);

        const sql = `
            SELECT DISTINCT
                ov.vstdate                                AS "วันที่รับบริการ",
                ov.vsttime                                AS "เวลารับบริการ",
                ov.hn                                     AS "HN",
                ov.vn                                     AS "VN",
                CONCAT(pt.pname, pt.fname, ' ', pt.lname) AS "ชื่อ-นามสกุล",
                pt.cid                                    AS "เลขบัตรประชาชน",
                pt.nationality                            AS "สัญชาติ",
                ov.pttype                                 AS "รหัสสิทธิ",
                ptt.name                                  AS "ชื่อสิทธิ",
                ${dxAgg}                                  AS "ICD10 ในวิสิต",
                ${icd9Agg}                                AS "ICD9 ในวิสิต",
                ${adpAllAgg}                              AS "ADP code ทั้งหมดในวิสิต",
                ${flagCols}
            FROM ovst ov
            INNER JOIN patient pt ON pt.hn = ov.hn
            LEFT  JOIN pttype ptt ON ptt.pttype = ov.pttype
            WHERE ov.vstdate BETWEEN ${ph(1)} AND ${ph(2)}
                -- ตัดวิสิตที่ Admit ออก (รับไว้นอนโรงพยาบาลแล้ว ไม่นับเป็นผู้ป่วยนอก)
                AND COALESCE(ov.an, '') IN ('', '0')
                -- ลำดับที่ 1 สิทธิ UCS / WEL
                AND ov.pttype IN (
                    SELECT p2.pttype FROM pttype p2 WHERE p2.hipdata_code IN ('UCS','WEL')
                )
                -- ลำดับที่ 2 คนไทยเท่านั้น
                AND pt.nationality = '99'
                -- ลำดับที่ 3 ต้องมีค่าใช้จ่าย ADP HD0001-HD0005 อย่างน้อยหนึ่งตัว
                AND EXISTS (
                    SELECT 1 FROM opitemrece oh JOIN nondrugitems nh ON nh.icode = oh.icode
                    WHERE oh.vn = ov.vn AND nh.nhso_adp_code IN ('HD0001','HD0002','HD0003','HD0004','HD0005')
                )
            ORDER BY ov.vstdate, ov.vn
        `;

        const raw = fsNormRows(await fsRun(cfg, sql, [dateFrom, dateTo]));

        // ประกอบผลตรวจทีละแถว
        const rows = raw.map(r => {
            const has = (k) => String(r[k] || r[k.toLowerCase()] || 'N').toUpperCase() === 'Y';
            const hdFound = [], missing = [];

            HD_RULES.forEach(rule => {
                if (!has('adp_' + rule.hd)) return;      // ไม่มี HD ตัวนี้ -> ข้ามเงื่อนไขนี้
                hdFound.push(rule.hd);
                if (rule.adp && !has('adp_' + rule.adp)) missing.push(`ADP ${rule.adp} (จาก ${rule.hd})`);
                if (rule.icd9 && !has('icd9_' + rule.icd9)) missing.push(`ICD9 ${rule.icd9} (จาก ${rule.hd})`);
            });

            const out = {
                'วันที่รับบริการ': r['วันที่รับบริการ'],
                'เวลารับบริการ': r['เวลารับบริการ'],
                'HN': r['HN'],
                'VN': r['VN'],
                'ชื่อ-นามสกุล': r['ชื่อ-นามสกุล'],
                'เลขบัตรประชาชน': r['เลขบัตรประชาชน'],
                'สัญชาติ': r['สัญชาติ'],
                'รหัสสิทธิ': r['รหัสสิทธิ'],
                'ชื่อสิทธิ': r['ชื่อสิทธิ'],
                'ADP HD ที่พบ': hdFound.join(', ') || '-',
                'สิ่งที่ขาด': missing.join(' · ') || '-',
                'สถานะ': hdFound.length === 0 ? 'ไม่มีรายการ HD'
                        : (missing.length ? 'ต้องเพิ่ม' : 'ครบ'),
                'ICD10 ในวิสิต': r['ICD10 ในวิสิต'],
                'ICD9 ในวิสิต': r['ICD9 ในวิสิต'],
                'ADP code ทั้งหมดในวิสิต': r['ADP code ทั้งหมดในวิสิต']
            };
            // เก็บรายการที่ขาดแบบมีโครงสร้างไว้ให้ Tools เพิ่มข้อมูลใช้ต่อในอนาคต
            out.__missing = missing;
            return out;
        });

        const needFix = rows.filter(r => r['สถานะ'] === 'ต้องเพิ่ม').length;
        const noHd = rows.filter(r => r['สถานะ'] === 'ไม่มีรายการ HD').length;

        // ไม่ส่ง __missing ออกไปเป็นคอลัมน์ในตาราง
        const data = rows.map(r => { const o = Object.assign({}, r); delete o.__missing; return o; });

        res.json({ success: true, data, count: data.length, needFix, noHd });
    } catch (error) {
        console.error('feeschedule-hd error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ============================================================================
// HD — เพิ่มข้อมูลที่ขาด (ICD9 ลง ovstdiag / ADP ลง opitemrece)
// ----------------------------------------------------------------------------
// เพิ่มเฉพาะ VN ที่ผู้ใช้ติ๊กเลือกมา และประเมินสิ่งที่ขาดใหม่ฝั่ง server ทุกครั้ง
// ไม่เชื่อค่าที่ส่งมาจากหน้าเว็บ กันกรณีข้อมูลเปลี่ยนไปหลังจากกดค้นหา
// ก่อนเพิ่มทุกรายการจะเช็คซ้ำอีกครั้ง ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-hd-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns } = cfg;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        // คอลัมน์ที่มีจริงใน opitemrece (แต่ละรุ่นไม่เท่ากัน) จะได้ใส่เฉพาะที่มี
        const colSql = isPg
            ? `SELECT column_name FROM information_schema.columns WHERE table_name = 'opitemrece'`
            : `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'opitemrece'`;
        const colRows = await fsRun(cfg, colSql, isPg ? [] : [database]);
        const oprCols = new Set(colRows.map(r => String(r.column_name || r.COLUMN_NAME).toLowerCase()));

        const results = [];
        let addedDiag = 0, addedItem = 0, skipped = 0, failed = 0;
        const errors = [];

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        try {
            for (const vn of vns) {
                const detail = { vn: vn, diag: [], item: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor, pttype FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    const hdRows = await q(
                        `SELECT DISTINCT n.nhso_adp_code AS code
                         FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                         WHERE o.vn = ${P(1)} AND n.nhso_adp_code IN ('HD0001','HD0002','HD0003','HD0004','HD0005')`, [vn]);
                    const hdSet = new Set(hdRows.map(r => String(r.code || r.CODE)));

                    for (const rule of HD_RULES) {
                        if (!hdSet.has(rule.hd)) continue;

                        // ---- ICD9 -> ovstdiag.icd10 ----
                        if (rule.icd9) {
                            const dup = await q(
                                `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, rule.icd9]);
                            if (dup.length) {
                                detail.skip.push(`ICD9 ${rule.icd9} มีอยู่แล้ว`);
                                skipped++;
                            } else {
                                if (isPg) {
                                    const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                                    await q(
                                        `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                         VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                        [sid, v.vn, rule.icd9, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                                } else {
                                    await q(
                                        `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                         VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                        [v.vn, rule.icd9, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                                }
                                detail.diag.push(rule.icd9);
                                addedDiag++;
                            }
                        }

                        // ---- ADP -> opitemrece ----
                        if (rule.adp) {
                            const dupI = await q(
                                `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                                 WHERE o.vn = ${P(1)} AND n.nhso_adp_code = ${P(2)}`, [vn, rule.adp]);
                            if (dupI.length) {
                                detail.skip.push(`ADP ${rule.adp} มีอยู่แล้ว`);
                                skipped++;
                                continue;
                            }
                            const items = await q(
                                `SELECT icode, name, price, income FROM nondrugitems
                                 WHERE nhso_adp_code = ${P(1)} AND istatus = 'Y' ORDER BY icode`, [rule.adp]);
                            if (!items.length) {
                                detail.skip.push(`ไม่พบรายการ ADP ${rule.adp} ที่เปิดใช้งาน (istatus='Y')`);
                                skipped++;
                                continue;
                            }
                            const it = items[0];
                            const price = Number(it.price || 0);

                            const want = {
                                hos_guid: newHosGuid(),
                                vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                                icode: it.icode, qty: 1, unitprice: price, sum_price: price,
                                paidst: '02', income: it.income, doctor: v.doctor, staff: v.doctor,
                                pttype: v.pttype
                            };
                            const cols = Object.keys(want).filter(c => oprCols.has(c));
                            const vals = cols.map(c => want[c]);
                            const marks = cols.map((_, i) => isPg ? `$${i + 1}` : '?').join(',');
                            await q(`INSERT INTO opitemrece (${cols.join(',')}) VALUES (${marks})`, vals);

                            detail.item.push(`ADP ${rule.adp} icode ${it.icode} ราคา ${price}`);
                            addedItem++;
                        }
                    }
                } catch (e) {
                    detail.error = e.message;
                    failed++;
                    errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, addedDiag: addedDiag, addedItem: addedItem, skipped: skipped, failed: failed, errors: errors, results: results });
    } catch (error) {
        console.error('add-feeschedule-hd-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// วางแผนครอบครัว — Tools เพิ่มวินิจฉัย/ICD9 ที่ขาด (เขียนลง ovstdiag)
// ----------------------------------------------------------------------------
// รหัสที่จะเพิ่มมาจากตาราง FP_SUBS ฝั่ง server ตาม sub ที่ส่งมา
// ไม่รับรหัสจากหน้าเว็บโดยตรง กันการยิงเพิ่มรหัสอะไรก็ได้
// ============================================================================
app.post('/api/add-feeschedule-fp-missing', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns, sub } = cfg;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const S = FP_SUBS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนูย่อย: ' + sub });

        const codes = [];
        if (S.icd10) S.icd10.forEach(c => codes.push(c));
        if (S.icd9) codes.push(S.icd9);
        if (!codes.length) return res.json({ success: false, error: 'เมนูนี้ไม่มีรหัสที่ต้องเพิ่ม' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: [], skip: [], error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    for (const code of codes) {
                        const dup = await q(
                            `SELECT 1 AS x FROM ovstdiag WHERE vn = ${P(1)} AND icd10 = ${P(2)}`, [vn, code]);
                        if (dup.length) { detail.skip.push(code + ' มีอยู่แล้ว'); skipped++; continue; }

                        if (isPg) {
                            const sid = (await q(`SELECT get_serialnumber('ovst_diag_id') AS sid`))[0].sid;
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES ($1,$2,$3,$4,$5,$6,'4',$7,$8,NOW())`,
                                [sid, v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        } else {
                            await q(
                                `INSERT INTO ovstdiag (ovst_diag_id, vn, icd10, hn, vstdate, vsttime, diagtype, doctor, staff, update_datetime)
                                 VALUES (get_serialnumber('ovst_diag_id'),?,?,?,?,?,'4',?,?,NOW())`,
                                [v.vn, code, v.hn, v.vstdate, v.vsttime, v.doctor, v.doctor]);
                        }
                        detail.added.push(code);
                        added++;
                    }
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added: added, skipped: skipped, failed: failed, errors: errors, results: results, codes: codes });
    } catch (error) {
        console.error('add-feeschedule-fp-missing error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// วางแผนครอบครัว — Tools ตัด ADP ที่ห้ามมี (WALKIN / ER-EXT)
// รหัสที่ตัดมาจาก FP_SUBS ตาม sub ไม่รับจากหน้าเว็บ
// หมายเหตุ: ใส่ห่วงอนามัย (FP001) ตัดเฉพาะ WALKIN ตามโจทย์
// ============================================================================
app.post('/api/delete-feeschedule-fp-adp', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns, sub } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const S = FP_SUBS[sub];
        if (!S) return res.json({ success: false, error: 'ไม่รู้จักเมนูย่อย: ' + sub });
        const ex = S.exclude || [];
        if (!ex.length) return res.json({ success: false, error: 'เมนูนี้ไม่มีรหัสที่ต้องตัด' });

        const list = ex.map(c => `'${c}'`).join(',');
        const SUB = `SELECT icode FROM nondrugitems WHERE nhso_adp_code IN (${list})`;
        let deleted = 0, removedRows = 0, failed = 0;
        const errors = [];

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    const r = await client.query(`DELETE FROM opitemrece WHERE vn = $1 AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.rowCount || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    const [r] = await connection.execute(`DELETE FROM opitemrece WHERE vn = ? AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.affectedRows || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }

        res.json({ success: true, deleted: deleted, removedRows: removedRows, failed: failed, errors: errors, codes: ex });
    } catch (error) {
        console.error('delete-feeschedule-fp-adp error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ============================================================================
// ER คุณภาพ — Tools เติมค่าใช้จ่าย ADP ER-EXT ให้วิสิตที่เลือก
// เลือกรายการที่เปิดใช้งาน (istatus='Y') qty=1 unitprice จากราคาของรายการ paidst='02'
// เช็คซ้ำก่อนทุกครั้ง ถ้ามีอยู่แล้วจะข้าม
// ============================================================================
app.post('/api/add-feeschedule-er-erext', async (req, res) => {
    const unlock = await fsLockWrites();   // ต่อคิว กันสองคำขอเขียนพร้อมกัน
    try {
        const cfg = req.body;
        const { host, port, database, user, password, type, vns } = cfg;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const isPg = type === 'postgresql';
        const P = (n) => isPg ? `$${n}` : '?';

        const colSql = isPg
            ? `SELECT column_name FROM information_schema.columns WHERE table_name = 'opitemrece'`
            : `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'opitemrece'`;
        const colRows = await fsRun(cfg, colSql, isPg ? [] : [database]);
        const oprCols = new Set(colRows.map(r => String(r.column_name || r.COLUMN_NAME).toLowerCase()));

        const conn = isPg
            ? new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 60000 })
            : await mysql.createConnection({ host, port, user, password, database, connectTimeout: 60000 });
        if (isPg) await conn.connect();

        const q = async (sql, params) => {
            if (isPg) return (await conn.query(sql, params || [])).rows;
            const [r] = await conn.execute(sql, params || []);
            return r;
        };

        let added = 0, skipped = 0, failed = 0;
        const errors = [], results = [];

        try {
            for (const vn of vns) {
                const detail = { vn: vn, added: null, skip: null, error: null };
                try {
                    const ov = await q(`SELECT vn, hn, vstdate, vsttime, doctor, pttype FROM ovst WHERE vn = ${P(1)}`, [vn]);
                    if (!ov.length) { detail.error = 'ไม่พบวิสิตนี้'; failed++; results.push(detail); continue; }
                    const v = ov[0];

                    const dup = await q(
                        `SELECT 1 AS x FROM opitemrece o JOIN nondrugitems n ON n.icode = o.icode
                         WHERE o.vn = ${P(1)} AND n.nhso_adp_code = 'ER-EXT'`, [vn]);
                    if (dup.length) { detail.skip = 'มี ER-EXT อยู่แล้ว'; skipped++; results.push(detail); continue; }

                    const items = await q(
                        `SELECT icode, name, price, income FROM nondrugitems
                         WHERE nhso_adp_code = 'ER-EXT' AND istatus = 'Y' ORDER BY icode`, []);
                    if (!items.length) {
                        detail.skip = "ไม่พบรายการ ADP ER-EXT ที่เปิดใช้งาน (istatus='Y')";
                        skipped++; results.push(detail); continue;
                    }
                    const it = items[0];
                    const price = Number(it.price || 0);

                    const want = {
                        hos_guid: newHosGuid(),
                        vn: v.vn, hn: v.hn, vstdate: v.vstdate, vsttime: v.vsttime,
                        icode: it.icode, qty: 1, unitprice: price, sum_price: price,
                        paidst: '02', income: it.income, doctor: v.doctor, staff: v.doctor,
                        pttype: v.pttype
                    };
                    const cols = Object.keys(want).filter(c => oprCols.has(c));
                    const vals = cols.map(c => want[c]);
                    const marks = cols.map((_, i) => isPg ? `$${i + 1}` : '?').join(',');
                    await q(`INSERT INTO opitemrece (${cols.join(',')}) VALUES (${marks})`, vals);

                    detail.added = `icode ${it.icode} ราคา ${price}`;
                    added++;
                } catch (e) {
                    detail.error = e.message; failed++; errors.push(`${vn}: ${e.message}`);
                }
                results.push(detail);
            }
        } finally {
            await conn.end();
        }

        res.json({ success: true, added: added, skipped: skipped, failed: failed, errors: errors, results: results, codes: ['ER-EXT'] });
    } catch (error) {
        console.error('add-feeschedule-er-erext error:', error);
        res.json({ success: false, error: error.message });
    } finally {
        unlock();
    }
});

// ============================================================================
// ER คุณภาพ — Tools ลบค่าใช้จ่าย ADP WALKIN ออกจากวิสิตที่เลือก
// ============================================================================
app.post('/api/delete-feeschedule-er-walkin', async (req, res) => {
    try {
        const { host, port, database, user, password, type, vns } = req.body;
        if (!vns || !vns.length) return res.json({ success: false, error: 'ไม่มีรายการที่เลือก' });

        const SUB = `SELECT icode FROM nondrugitems WHERE nhso_adp_code = 'WALKIN'`;
        let deleted = 0, removedRows = 0, failed = 0;
        const errors = [];

        if (type === 'postgresql') {
            const client = new PgClient({ host, port: parseInt(port), database, user, password, connectionTimeoutMillis: 30000 });
            await client.connect();
            for (const vn of vns) {
                try {
                    const r = await client.query(`DELETE FROM opitemrece WHERE vn = $1 AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.rowCount || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await client.end();
        } else {
            const connection = await mysql.createConnection({ host, port, user, password, database, connectTimeout: 30000 });
            for (const vn of vns) {
                try {
                    const [r] = await connection.execute(`DELETE FROM opitemrece WHERE vn = ? AND icode IN (${SUB})`, [vn]);
                    deleted++; removedRows += (r.affectedRows || 0);
                } catch (e) { failed++; errors.push(`${vn}: ${e.message}`); }
            }
            await connection.end();
        }

        res.json({ success: true, deleted: deleted, removedRows: removedRows, failed: failed, errors: errors });
    } catch (error) {
        console.error('delete-feeschedule-er-walkin error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ---- รายชื่อสิทธิที่เปิดใช้งาน สำหรับแผงตั้งค่ากรองตามสิทธิ ----
app.post('/api/get-pttype-active-list', async (req, res) => {
    try {
        const rows = await fsRun(req.body, `
            SELECT pttype, name, hipdata_code
            FROM pttype
            WHERE isuse = 'Y'
            ORDER BY pttype
        `, []);
        res.json({ success: true, data: rows, count: rows.length });
    } catch (error) {
        console.error('pttype-active-list error:', error);
        res.json({ success: false, error: error.message });
    }
});

// Shutdown endpoint — used by ปิดระบบ.vbs
app.post('/api/shutdown', (req, res) => {
    res.json({ success: true });
    setTimeout(() => process.exit(0), 300);
});

// Start server
app.listen(PORT, () => {
    console.log(`✅ Pre Check Export - พร้อมใช้งาน`);
    console.log(`🌐 เปิดเบราว์เซอร์ที่: http://localhost:${PORT}`);
    console.log(`   *** อย่าปิดหน้าต่างนี้ขณะใช้งาน ***`);
});

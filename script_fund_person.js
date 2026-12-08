/* ============================================================================
   ตรวจสอบรายคน (Person Check) — ใช้ร่วมกันทุกหน้า fund_*.html ยกเว้น Fee Schedule
   ----------------------------------------------------------------------------
   แนวคิด: เลิกตรวจแยกทีละแฟ้มตามเมนูด้านซ้าย เปลี่ยนเป็นตรวจรายคน
     - ดึงทุกแฟ้มของกองทุนนั้นมาพร้อมกัน แล้วรวมเป็น 1 แถวต่อ 1 VN (ผู้ป่วยหนึ่งครั้งบริการ)
     - ฟิลด์ชื่อเดียวกันจากคนละแฟ้ม แสดงเป็นคอลัมน์เดียวกัน (เทียบชื่อแบบไม่สนตัวพิมพ์)
     - ค่าที่ไม่ถูกต้อง (check_xxx = 'N') ยังเป็นพื้นแดงเหมือนเดิม
     - คอลัมน์สุดท้ายบอกว่า VN นั้นต้องไปแก้แฟ้มไหนบ้าง (ชื่อเดียวกับเมนูด้านซ้ายเดิม)
     - กดที่แถวเพื่อกางรายละเอียดรายแฟ้ม พร้อมปุ่มแก้ไขของเดิมที่แต่ละหน้าส่งเข้ามา

   วิธีใช้ในหน้ากองทุน (วางไว้ท้าย body หลัง script เดิมของหน้า):
     <script src="script_fund_person.js"></script>
     <script>
       PersonCheck.init({
         idFields: ['vn'],                // IPD ใช้ ['an','vn']
         idLabel:  'VN',
         files: [ {key,label,code,endpoint,body?}, ... ],
         rowActions: function (fileKey, row) { return '<button ...>'; }   // ไม่ใส่ก็ได้
       });
     </script>
   ============================================================================ */
(function () {
    'use strict';

    var PC = {
        cfg: { files: [], idFields: ['vn', 'an'], idLabel: 'VN', rowActions: null },
        raw: {},        // fileKey -> rows[]
        failed: [],     // [{key,label,error}]
        persons: [],
        columns: [],    // [{key,label,files:[fileKey]}]
        page: 1,
        rowsPerPage: 20,
        expanded: {},
        searched: false
    };
    window.PersonCheck = PC;

    /* ------------------------------------------------------------------ util */

    function esc(v) {
        return String(v === null || v === undefined ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function isEmpty(v) { return v === undefined || v === null || String(v).trim() === ''; }

    // ชื่อคอลัมน์จาก API มาไม่เหมือนกัน (HN / hn / Name / name) จึงเทียบด้วยตัวพิมพ์เล็กเสมอ
    function lcMap(row) {
        if (row.__lc) return row.__lc;
        var m = {};
        Object.keys(row).forEach(function (k) { m[k.toLowerCase()] = row[k]; });
        try { Object.defineProperty(row, '__lc', { value: m, enumerable: false, configurable: true }); }
        catch (e) { /* ไม่สำคัญ ใช้ต่อได้ */ }
        return m;
    }
    function fld(row, name) { return lcMap(row)[String(name).toLowerCase()]; }
    function pick(row, names) {
        for (var i = 0; i < names.length; i++) {
            var v = fld(row, names[i]);
            if (!isEmpty(v)) return String(v).trim();
        }
        return '';
    }

    function fmtDate(v) {
        if (isEmpty(v)) return '';
        var s = String(v);
        if (s.indexOf('T') > -1) s = s.split('T')[0];
        return s;
    }

    function personName(row) {
        var n = pick(row, ['name', 'ptname', 'patient_name', 'fullname', 'pt_name']);
        if (n) return n;
        var p = pick(row, ['pname']), f = pick(row, ['fname']), l = pick(row, ['lname']);
        return (p + f + (l ? ' ' + l : '')).trim();
    }

    function personDate(row) {
        return fmtDate(pick(row, ['vsdate', 'vstdate', 'visit_date', 'date_serv', 'dateopd', 'dateadm',
                                  'datedsc', 'servicedate', 'regdate', 'date']));
    }

    // จับคู่คอลัมน์ค่า <-> คอลัมน์ check_ ของแต่ละแฟ้ม
    // บางคิวรี (ฝั่ง FDH/e-Claim) ตั้งชื่อไม่ตรงกัน เช่น provis_code คู่กับ check_clinic
    // แต่เขียนเรียงติดกันเสมอเป็น "คอลัมน์ค่า, check_ชื่อมาตรฐาน" จึงถอยไปหยิบคอลัมน์ก่อนหน้า

    /* --------------------------------------------------- คำอธิบายฟิลด์ (tooltip)
       คีย์เป็นชื่อฟิลด์มาตรฐานตัวพิมพ์เล็ก (ส่วนที่ตามหลัง check_)
       ฟิลด์ไหนไม่มีในนี้ จะโชว์แค่ชื่อคอลัมน์จริงกับแฟ้มต้นทาง                      */
    var FIELD_INFO = {
        // ข้อมูลสิทธิ
        inscl: 'รหัสสิทธิหลัก (กลุ่มสิทธิการรักษา)',
        subinscl: 'รหัสสิทธิย่อย',
        subtype: 'รหัสสิทธิของวิสิต (pttype)',
        hipdata_code: 'กลุ่มสิทธิตามมาตรฐาน สปสช.',
        pttype: 'รหัสสิทธิการรักษา',
        hospmain: 'รหัสโรงพยาบาลหลัก (แม่ข่าย) ของสิทธิ',
        hospsub: 'รหัสโรงพยาบาลรอง (หน่วยบริการปฐมภูมิ)',
        permitno: 'เลขที่อนุมัติ/Authorization Code ของสิทธิ',
        dateexp: 'วันหมดอายุของสิทธิ',
        htype: 'ประเภทหน่วยบริการ',
        hmain: 'รหัสโรงพยาบาลหลักที่บันทึกในใบแจ้งหนี้',

        // ข้อมูลผู้ป่วย
        cid: 'เลขประจำตัวประชาชน 13 หลัก',
        person_id: 'เลขประจำตัวประชาชนของผู้รับบริการ',
        ptname: 'ชื่อ-นามสกุลผู้ป่วย',
        pname: 'คำนำหน้าชื่อ',
        fname: 'ชื่อ',
        lname: 'นามสกุล',
        birthday: 'วันเดือนปีเกิด',
        sex: 'เพศ (1 = ชาย, 2 = หญิง)',
        marrystatus: 'สถานภาพสมรส',
        occupation: 'รหัสอาชีพ',
        nationality: 'รหัสสัญชาติ (99 = ไทย)',
        chwpart: 'รหัสจังหวัดตามที่อยู่',
        amppart: 'รหัสอำเภอตามที่อยู่',

        // วิสิตผู้ป่วยนอก
        seq: 'เลขที่วิสิต (VN)',
        clinic: 'รหัสคลินิก/แผนกที่รับบริการ (provis_code)',
        dateopd: 'วันที่รับบริการผู้ป่วยนอก',
        timeopd: 'เวลารับบริการผู้ป่วยนอก',
        uuc: 'การขอใช้สิทธิของวิสิตนี้ (request_funds)',
        detail: 'อาการสำคัญที่มาพบแพทย์ (chief complaint)',
        btemp: 'อุณหภูมิร่างกาย',
        sbp: 'ความดันโลหิตตัวบน',
        dbp: 'ความดันโลหิตตัวล่าง',
        pr: 'อัตราการเต้นของชีพจร',
        rr: 'อัตราการหายใจ',
        optype: 'ประเภทบริการตาม Fee Schedule',
        typein: 'ประเภทการมารับบริการ (ovstist)',
        typeout: 'สถานะการจำหน่ายจากห้องฉุกเฉิน',

        // วินิจฉัยและหัตถการ
        diag: 'รหัสวินิจฉัยโรค ICD-10',
        diagtype: 'ประเภทการวินิจฉัย (1 = โรคหลัก)',
        dxtype: 'ประเภทการวินิจฉัย',
        drdx: 'เลขใบประกอบวิชาชีพของแพทย์ผู้วินิจฉัย',
        licenceno: 'เลขใบประกอบวิชาชีพของแพทย์ผู้วินิจฉัย',
        licenseno: 'เลขใบประกอบวิชาชีพของแพทย์ผู้ทำหัตถการ',
        oper: 'รหัสหัตถการ ICD-9-CM',
        dropid: 'เลขใบประกอบวิชาชีพของผู้ทำหัตถการ',
        timein: 'เวลาเริ่มทำหัตถการ',
        timeout: 'เวลาสิ้นสุดหัตถการ',
        datein: 'วันที่เริ่มทำหัตถการ',
        dateout: 'วันที่สิ้นสุดหัตถการ',

        // ส่งต่อ
        referout_type: 'ประเภทการส่งต่อผู้ป่วยออก',
        refer_type: 'ประเภทการส่งต่อ',
        refer_hospcode: 'รหัสโรงพยาบาลที่ส่งต่อไป',

        // ผู้ป่วยใน
        dateadm: 'วันที่รับไว้นอนโรงพยาบาล',
        timeadm: 'เวลารับไว้นอนโรงพยาบาล',
        datedsc: 'วันที่จำหน่ายออกจากโรงพยาบาล',
        timedsc: 'เวลาจำหน่ายออกจากโรงพยาบาล',
        dischs: 'สถานะการจำหน่าย (หาย/ทุเลา/เสียชีวิต ฯลฯ)',
        discht: 'ประเภทการจำหน่าย (กลับบ้าน/ส่งต่อ ฯลฯ)',
        warddsc: 'หอผู้ป่วยที่จำหน่าย',
        dept: 'แผนกที่รับผิดชอบการนอน',
        adm_w: 'น้ำหนักแรกรับ (กิโลกรัม)',
        svctype: 'ประเภทบริการผู้ป่วยใน',

        // ค่าใช้จ่าย
        total: 'ค่าใช้จ่ายรวมของวิสิต',
        amount: 'จำนวนที่ให้บริการ/จ่าย',
        qty: 'จำนวน',
        unitprice: 'ราคาต่อหน่วย',
        chargeamt: 'จำนวนเงินที่เรียกเก็บ',
        claimup: 'ราคาที่เบิกได้ต่อหน่วย',
        claimamount: 'จำนวนเงินที่ขอเบิก',
        use_status: 'สถานะการจ่ายเงิน (paidst 02 = เบิกได้)',
        billmuad: 'หมวดค่าใช้จ่ายตามใบเสร็จ',
        stdcode: 'รหัสมาตรฐานที่ใช้ส่งเบิก (ยา = sks_drug_code, อื่น ๆ = billcode)',
        invno: 'เลขที่ใบแจ้งหนี้ (debt_id)',
        vercode: 'Approve Code จากการรูดบัตร/อนุมัติ',
        debt_id: 'เลขที่ใบแจ้งหนี้',
        income_phdb_code: 'รหัสหมวดค่าใช้จ่ายสำหรับแฟ้ม PHDB',
        adp_code: 'รหัสรายการ ADP (บริการเพิ่มเติม)',
        adp_price: 'ราคารายการ ADP',
        adp_type: 'ประเภทรายการ ADP',

        // ยาและเวชภัณฑ์
        did: 'รหัสยามาตรฐาน 24 หลัก',
        didstd: 'รหัส TMT ของยา',
        unit: 'หน่วยบรรจุของยา',
        drugprice: 'ราคาขายต่อหน่วย',
        drugcost: 'ราคาทุนต่อหน่วย',
        drugremark: 'เหตุผลการสั่งใช้ยานอกบัญชียาหลัก',
        prdcat: 'หมวดหมู่สินค้าตามมาตรฐาน',
        drgid: 'รหัสยา/เวชภัณฑ์มาตรฐานที่ใช้ส่งเบิก',
        sigcode: 'รหัสวิธีใช้ยา',
        sigtext: 'ข้อความวิธีใช้ยา',
        quantity: 'จำนวนที่จ่าย',
        reimbprice: 'ราคาที่เบิกได้',

        // แล็บ
        labtest: 'รหัสรายการตรวจแล็บมาตรฐาน',
        labresult: 'ผลการตรวจแล็บ',

        vn: 'เลขที่วิสิต (VN) ที่อ้างถึง',
        refer: 'ข้อมูลการส่งต่อ',
        refertype: 'ประเภทการส่งต่อ',
        icd9: 'รหัสหัตถการ ICD-9-CM',
        // OPDx
        class: 'ประเภทของรายการ',
        sl: 'ลำดับรายการ',
        codeset: 'ชุดรหัสที่ใช้',
        code: 'รหัสที่ส่งเบิก'
    };

    // ข้อความ tooltip ของคอลัมน์หนึ่ง — คำอธิบาย + แฟ้มต้นทาง + คอลัมน์จริง + ปลายทางที่บันทึก
    function fieldTooltip(col) {
        var parts = [];
        var desc = FIELD_INFO[col.key] || (PC.cfg.fieldLabels || {})[col.key];
        parts.push(col.label + (desc ? ' — ' + desc : ''));
        parts.push('แฟ้ม: ' + col.files.map(fileLabel).join(', '));
        var raws = [];
        col.files.forEach(function (fk) {
            var vk = fieldMap(fk).byCheck['check_' + col.key];
            if (vk && vk.toLowerCase() !== col.key && raws.indexOf(vk) === -1) raws.push(vk);
        });
        if (raws.length) parts.push('คอลัมน์จริง: ' + raws.join(', '));
        var target = [];
        col.files.forEach(function (fk) {
            if (editorFor(fk, [col.key])) target.push(fileLabel(fk));
        });
        parts.push(target.length ? 'แก้ไขได้จากแฟ้ม: ' + target.join(', ') : 'แก้ไขจากหน้านี้ไม่ได้');
        return parts.join('\n');
    }

    var fieldMaps = {};
    function fieldMap(fileKey) {
        if (fieldMaps[fileKey]) return fieldMaps[fileKey];
        var m = { byCheck: {}, byValue: {} };
        var row = (PC.raw[fileKey] || [])[0];
        if (row) {
            var keys = Object.keys(row);
            keys.forEach(function (k, i) {
                if (k.toLowerCase().indexOf('check_') !== 0) return;
                var field = k.slice(6);
                var vk = null;
                for (var j = 0; j < keys.length; j++) {
                    if (keys[j].toLowerCase() === field.toLowerCase()) { vk = keys[j]; break; }
                }
                if (!vk) {
                    var prev = i > 0 ? keys[i - 1] : null;
                    if (prev && prev.toLowerCase().indexOf('check_') !== 0) vk = prev;
                }
                if (vk) {
                    m.byCheck[k.toLowerCase()] = vk;
                    if (!m.byValue[vk.toLowerCase()]) m.byValue[vk.toLowerCase()] = k;
                }
            });
        }
        fieldMaps[fileKey] = m;
        return m;
    }

    // AN ของเคสผ่าตัดวันเดียวถูกเติม ODS ไว้ข้างหน้า ต้องตัดออกก่อนเทียบกับตาราง ipt
    function baseAn(v) { return String(v == null ? '' : v).replace(/^ODS/i, ''); }

    // ชื่อฟิลด์ที่ API คืนมาเป็นตัวพิมพ์เล็กบ้างใหญ่บ้าง (PostgreSQL พับ alias เป็นตัวพิมพ์เล็ก)
    // เก็บคีย์ของ editor เป็นตัวพิมพ์เล็กทั้งหมด แล้วค้นด้วยตัวพิมพ์เล็กเสมอ
    function normalizeEditors(src) {
        var out = {};
        Object.keys(src || {}).forEach(function (fileKey) {
            var m = {};
            Object.keys(src[fileKey] || {}).forEach(function (field) {
                m[String(field).toLowerCase()] = src[fileKey][field];
            });
            out[fileKey] = m;
        });
        return out;
    }

    function editorFor(fileKey, names) {
        var m = (PC.cfg.editors || {})[fileKey] || {};
        for (var i = 0; i < names.length; i++) {
            var n = names[i];
            if (n && m[String(n).toLowerCase()]) return m[String(n).toLowerCase()];
        }
        return null;
    }

    function checkKeysOf(row) {
        return Object.keys(row).filter(function (k) { return k.toLowerCase().indexOf('check_') === 0; });
    }

    function isBadRow(row) {
        return checkKeysOf(row).some(function (k) { return String(row[k]).toUpperCase() === 'N'; });
    }

    function fileByKey(key) {
        var f = null;
        PC.cfg.files.forEach(function (x) { if (x.key === key) f = x; });
        return f;
    }

    function fileLabel(key) {
        var f = fileByKey(key);
        return f ? f.label : String(key).toUpperCase();
    }

    /* --------------------------------------------------------------- fetching */

    function buildBody(file, config, dateFrom, dateTo) {
        var body = {
            host: config.host, port: config.port, database: config.database,
            user: config.user, password: config.password, type: config.type,
            dateFrom: dateFrom, dateTo: dateTo,
            selectedPttypes: (typeof getSelectedPttypes === 'function') ? getSelectedPttypes() : [],
            hipdata_code: window.hipdataCode || 'OFC'
        };
        // พารามิเตอร์เพิ่มของทั้งหน้า (เช่น FDH มีกลุ่มสิทธิ / ติ๊ก OPD-IPD)
        [PC.cfg.extraBody, file.body].forEach(function (src) {
            if (!src) return;
            var extra = (typeof src === 'function') ? src() : src;
            Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
        });
        return body;
    }

    PC.runId = 0;

    // ทยอยยิงทีละไม่กี่แฟ้ม ไม่ยิงพร้อมกันทั้งหมด
    // ยิงพร้อมกัน 17 แฟ้ม ฐานข้อมูลจะแย่งกันทำงานจนแฟ้มที่หนักสุดถูกตัดกลางคัน
    function runPooled(items, limit, worker) {
        var i = 0;
        function next() {
            if (i >= items.length) return Promise.resolve();
            var item = items[i++];
            return worker(item).then(next);
        }
        var lanes = [];
        for (var k = 0; k < Math.min(limit, items.length); k++) lanes.push(next());
        return Promise.all(lanes);
    }

    function fetchFile(file, config, dateFrom, dateTo, runId) {
        return fetch(window.API_BASE + file.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildBody(file, config, dateFrom, dateTo))
        }).then(function (r) { return r.json(); }).then(function (result) {
            if (runId !== undefined && runId !== PC.runId) return;   // รอบเก่าที่ถูกแซง ทิ้งผลไป
            if (result && result.success && Array.isArray(result.data)) {
                PC.raw[file.key] = result.data;
            } else {
                PC.raw[file.key] = [];
                PC.failed.push({ key: file.key, label: file.label, error: (result && result.error) || 'ไม่สามารถดึงข้อมูลได้' });
            }
        }).catch(function (err) {
            if (runId !== undefined && runId !== PC.runId) return;   // รอบเก่าที่ถูกแซง ทิ้งผลไป
            PC.raw[file.key] = [];
            PC.failed.push({ key: file.key, label: file.label, error: err.message });
        });
    }

    /* ---------------------------------------------------------------- merging */

    function buildPersons() {
        var byId = {}, order = [];
        var anToVn = PC.anToVn || {};   // AN ของการนอน -> VN ของวิสิตเดียวกัน
        var vnToAn = PC.vnToAn || {};
        var hnIndex = {};           // hn -> [person]
        var hnOnly = [];            // แถวที่มีแต่ HN (เช่นแฟ้มข้อมูลผู้ป่วย) เอาไปแปะทีหลัง
        var colMap = {}, colOrder = [];

        function noteColumns(row, fileKey) {
            checkKeysOf(row).forEach(function (ck) {
                var field = ck.replace(/^check_/i, '');
                if (!field) return;
                var k = field.toLowerCase();
                if (!colMap[k]) { colMap[k] = { key: k, label: field, files: [] }; colOrder.push(colMap[k]); }
                if (colMap[k].files.indexOf(fileKey) === -1) colMap[k].files.push(fileKey);
            });
        }

        function newPerson(id, hn) {
            var p = { id: id, an: vnToAn[id] || '', hn: hn || '', name: '', date: '', entries: [], badFiles: [] };
            byId[id] = p; order.push(p);
            if (hn) { (hnIndex[hn] = hnIndex[hn] || []).push(p); }
            return p;
        }

        function attach(person, fileKey, row) {
            person.entries.push({ file: fileKey, row: row });
            if (!person.name) person.name = personName(row);
            if (!person.date) person.date = personDate(row);
            if (!person.hn) {
                var hn = pick(row, ['hn']);
                if (hn) { person.hn = hn; (hnIndex[hn] = hnIndex[hn] || []).push(person); }
            }
            if (isBadRow(row) && person.badFiles.indexOf(fileKey) === -1) person.badFiles.push(fileKey);
        }

        // รอบที่ 1 — แถวที่ระบุ VN/AN ได้ จัดเข้าคนตาม VN/AN
        PC.cfg.files.forEach(function (file) {
            (PC.raw[file.key] || []).forEach(function (row) {
                noteColumns(row, file.key);
                var id = pick(row, PC.cfg.idFields.concat(['vn', 'an', 'seq', 'svid']));
                var hn = pick(row, ['hn']);
                if (!id) { if (hn) hnOnly.push({ file: file.key, row: row, hn: hn }); return; }
                // แถวฝั่งผู้ป่วยในคีย์ด้วย AN ย้ายไปรวมกับ VN ของวิสิตเดียวกัน จะได้เป็นคนเดียวแถวเดียว
                // เคสผ่าตัดวันเดียวคิวรีจะเติม ODS ไว้หน้า AN (ipt_admit_type_id = 5) ต้องตัดออกก่อนเทียบ
                var anKey = anToVn[id] ? id : (anToVn[baseAn(id)] ? baseAn(id) : null);
                if (anKey) {
                    if (!hn) hn = (PC.anToHn || {})[anKey] || '';
                    id = anToVn[anKey];
                }
                var p = byId[id] || newPerson(id, hn);
                attach(p, file.key, row);
            });
        });

        // รอบที่ 2 — แถวที่มีแต่ HN (แฟ้มระดับผู้ป่วย) แปะเข้าทุกวิสิตของ HN นั้น
        hnOnly.forEach(function (item) {
            var list = hnIndex[item.hn];
            if (list && list.length) {
                list.forEach(function (p) { attach(p, item.file, item.row); });
            } else {
                var p = newPerson('HN-' + item.hn, item.hn);
                attach(p, item.file, item.row);
            }
        });

        // คอลัมน์เรียงตามลำดับแฟ้มในเมนูเดิม
        colOrder.sort(function (a, b) {
            var ai = PC.cfg.files.findIndex(function (f) { return f.key === a.files[0]; });
            var bi = PC.cfg.files.findIndex(function (f) { return f.key === b.files[0]; });
            return ai - bi;
        });

        order.sort(function (a, b) {
            if (a.hn !== b.hn) return String(a.hn).localeCompare(String(b.hn));
            return String(a.id).localeCompare(String(b.id));
        });

        PC.persons = order;
        PC.columns = colOrder;
    }

    // ค่าในช่องหนึ่งของคนหนึ่ง — รวมทุกแถวทุกแฟ้มที่มีฟิลด์นี้
    function cellFor(person, col) {
        var vals = [], seen = {}, bad = false, present = false, badFiles = [];
        person.entries.forEach(function (e) {
            var chk = fld(e.row, 'check_' + col.key);
            if (chk === undefined) return;
            present = true;
            if (String(chk).toUpperCase() === 'N') {
                bad = true;
                if (badFiles.indexOf(e.file) === -1) badFiles.push(e.file);
            }
            var vk = fieldMap(e.file).byCheck['check_' + col.key];
            var v = vk ? e.row[vk] : fld(e.row, col.key);
            var sv = isEmpty(v) ? '' : String(v).trim();
            if (sv && !seen[sv]) { seen[sv] = 1; vals.push(sv); }
        });
        return { vals: vals, bad: bad, present: present, badFiles: badFiles };
    }

    /* --------------------------------------------------------------- rendering */

    function visiblePersons() {
        var errOnly = document.getElementById('show-errors-only');
        if (errOnly && errOnly.checked) {
            return PC.persons.filter(function (p) { return p.badFiles.length > 0; });
        }
        return PC.persons;
    }

    function btnStyle(active) {
        return 'padding:8px 14px; border:2px solid #e9f3fb; border-radius:6px; background:' +
            (active ? 'linear-gradient(135deg,#69a3d8 0%,#4e8cc6 100%)' : 'white') +
            '; color:' + (active ? 'white' : '#3a74ad') + '; cursor:pointer; font-weight:600;';
    }

    function render() {
        var area = document.getElementById('content-area');
        if (!area) return;

        if (!PC.searched) {
            area.innerHTML = '<div class="welcome-message"><h2>ตรวจสอบรายคน</h2>' +
                '<p>เลือกช่วงวันที่แล้วกด "🔍 ค้นหา" ระบบจะดึงทุกแฟ้มของกองทุนนี้มารวมเป็นรายคนให้</p></div>';
            return;
        }

        var data = visiblePersons();
        var total = data.length;
        var totalPages = Math.max(1, Math.ceil(total / PC.rowsPerPage));
        if (PC.page > totalPages) PC.page = totalPages;
        var start = (PC.page - 1) * PC.rowsPerPage;
        var end = Math.min(start + PC.rowsPerPage, total);
        var pageData = data.slice(start, end);

        var errOnly = document.getElementById('show-errors-only');
        var filtering = !!(errOnly && errOnly.checked);

        var html = '' +
            '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:15px;">' +
              '<h3 style="color:#3a74ad; margin:0; display:flex; align-items:center; gap:10px; flex-wrap:wrap;">' +
                 '<span>👤 ตรวจสอบรายคน (' + total.toLocaleString() +
                 (filtering ? ' / ทั้งหมด ' + PC.persons.length.toLocaleString() : '') + ' ' + esc(PC.cfg.idLabel) + ')</span>' +
                 (filtering ? '<span style="background:#c62828; color:#fff; border-radius:12px; padding:3px 12px; font-size:13px; font-weight:700;">🔴 กรองเฉพาะที่ต้องแก้ไข</span>' : '') +
                 '</h3>' +
              '<div style="display:flex; gap:10px; align-items:center;">' +
                '<button onclick="PersonCheck.exportExcel()" style="padding:8px 16px; background:linear-gradient(135deg,#43a047,#2e7d32); color:white; border:none; border-radius:8px; cursor:pointer; font-size:14px; font-weight:600; white-space:nowrap;">📥 Export Excel</button>' +
                '<label style="color:#546e7a; font-size:14px; font-weight:600;">แสดง:</label>' +
                '<select style="padding:8px 12px; border:2px solid #e9f3fb; border-radius:8px; font-size:14px; cursor:pointer;" onchange="PersonCheck.changeRowsPerPage(this.value)">' +
                  [20, 50, 100, 200, 500, 1000].map(function (n) {
                      return '<option value="' + n + '"' + (PC.rowsPerPage === n ? ' selected' : '') + '>' + n + '</option>';
                  }).join('') +
                '</select>' +
                '<span style="color:#546e7a; font-size:14px;">รายการ/หน้า</span>' +
              '</div>' +
            '</div>';

        // สรุปว่าแต่ละแฟ้มดึงมาได้กี่แถว จะได้เห็นทันทีว่าข้อมูลมาไหม ไม่ต้องเดา
        var counts = PC.cfg.files.map(function (f) {
            var n = (PC.raw[f.key] || []).length;
            var col = n ? '#3a74ad' : '#b0bec5';
            return '<span style="color:' + col + ';">' + esc(f.label) + ' ' + n + '</span>';
        }).join(' <span style="color:#cfd8dc;">·</span> ');
        html += '<div style="margin-bottom:14px; padding:8px 12px; background:#f7fbff; border:1px solid #e9f3fb; border-radius:8px; font-size:12px; line-height:1.9;">' +
                '<b style="color:#546e7a;">ดึงข้อมูลได้:</b> ' + counts + '</div>';

        if (PC.failed.length) {
            html += '<div style="margin-bottom:14px; padding:10px 14px; background:#fff8e1; border:1px solid #ffe082; border-radius:8px; color:#8d6e00; font-size:13px;">' +
                '⚠️ ดึงข้อมูลไม่สำเร็จ ' + PC.failed.length + ' แฟ้ม: ' +
                PC.failed.map(function (f) { return esc(f.label) + ' (' + esc(f.error) + ')'; }).join(' · ') +
                '</div>';
        }

        var hasAction = typeof PC.cfg.rowActions === 'function';

        html += '<div id="pc-scroll" style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;">' +
                '<thead><tr style="background:linear-gradient(135deg,#69a3d8 0%,#4e8cc6 100%); color:white;">' +
                th('ลำดับ') + (hasAction ? th('จัดการ') : '') + th('HN') + th(PC.cfg.idLabel) + th('ชื่อ-สกุล') + th('วันที่');

        PC.columns.forEach(function (c) {
            html += '<th title="' + esc(fieldTooltip(c)) +
                    '" style="padding:10px 8px; border:1px solid #e9f3fb; white-space:nowrap;">' + esc(c.label) + '</th>';
        });

        html += '<th style="padding:10px 8px; border:1px solid #ef9a9a; white-space:nowrap; background:#c62828;">แฟ้มที่ต้องแก้ไข</th>' +
                '</tr></thead><tbody>';

        var colspan = PC.columns.length + 6 + (hasAction ? 1 : 0);

        if (!pageData.length) {
            html += '<tr><td colspan="' + colspan + '" style="padding:20px; text-align:center; color:#546e7a;">ไม่พบข้อมูล</td></tr>';
        }

        pageData.forEach(function (p, i) {
            var n = start + i + 1;
            var bg = n % 2 === 0 ? '#f7fbff' : 'white';
            html += '<tr style="background:' + bg + '; cursor:pointer;" title="คลิกเพื่อดูรายละเอียดรายแฟ้ม" onclick="PersonCheck.openDetail(\'' + esc(p.id).replace(/'/g, '') + '\')">' +
                td(n, 'text-align:center;') +
                (hasAction ? actionCell(p) : '') +
                td(p.hn || '-') +
                idCell(p) +
                td(p.name || '-', 'white-space:nowrap;') +
                td(p.date || '-', 'white-space:nowrap;');

            PC.columns.forEach(function (c) {
                var cell = cellFor(p, c);
                if (!cell.present) { html += '<td style="padding:8px; border:1px solid #e9f3fb; color:#b0bec5; text-align:center;">–</td>'; return; }
                var text = cell.vals.length === 0 ? '-'
                         : cell.vals.length === 1 ? cell.vals[0]
                         : cell.vals[0] + ' (+' + (cell.vals.length - 1) + ')';
                var style = 'padding:8px; border:1px solid #e9f3fb; white-space:nowrap;';
                if (cell.bad) style += ' background:#f44336; color:white; font-weight:600;';
                html += '<td title="' + esc(fieldTooltip(c) + (cell.vals.length ? '\nค่า: ' + cell.vals.join(' | ') : '')) + '" style="' + style + '">' + esc(text) + '</td>';
            });

            if (p.badFiles.length) {
                html += '<td style="padding:8px; border:1px solid #e9f3fb; white-space:nowrap;">' +
                    p.badFiles.map(function (k) {
                        return '<span style="display:inline-block; margin:2px 3px; padding:3px 9px; background:#ffebee; color:#c62828; border:1px solid #ef9a9a; border-radius:12px; font-size:12px; font-weight:700;">' +
                               esc(fileLabel(k)) + '</span>';
                    }).join('') + '</td>';
            } else {
                html += '<td style="padding:8px; border:1px solid #e9f3fb; text-align:center; color:#2e7d32; font-weight:700;">ผ่าน</td>';
            }
            html += '</tr>';

        });

        html += '</tbody></table></div>';

        html += '<div style="display:flex; justify-content:space-between; align-items:center; margin-top:20px; flex-wrap:wrap; gap:15px;">' +
                '<div style="color:#546e7a; font-size:14px;">แสดง ' + (total ? start + 1 : 0) + '-' + end +
                ' จาก ' + total.toLocaleString() + ' ' + esc(PC.cfg.idLabel) + '</div><div style="display:flex; gap:5px; flex-wrap:wrap;">';

        var maxBtn = 7;
        var sp = Math.max(1, PC.page - Math.floor(maxBtn / 2));
        var ep = Math.min(totalPages, sp + maxBtn - 1);
        if (ep - sp < maxBtn - 1) sp = Math.max(1, ep - maxBtn + 1);
        html += '<button onclick="PersonCheck.goToPage(' + (PC.page - 1) + ')" style="' + btnStyle(false) +
                (PC.page === 1 ? 'opacity:0.4;cursor:not-allowed;' : '') + '"' + (PC.page === 1 ? ' disabled' : '') + '>← ก่อนหน้า</button>';
        if (sp > 1) {
            html += '<button onclick="PersonCheck.goToPage(1)" style="' + btnStyle(false) + '">1</button>';
            if (sp > 2) html += '<span style="padding:8px; color:#546e7a;">...</span>';
        }
        for (var i = sp; i <= ep; i++) {
            html += '<button onclick="PersonCheck.goToPage(' + i + ')" style="' + btnStyle(i === PC.page) + '">' + i + '</button>';
        }
        if (ep < totalPages) {
            if (ep < totalPages - 1) html += '<span style="padding:8px; color:#546e7a;">...</span>';
            html += '<button onclick="PersonCheck.goToPage(' + totalPages + ')" style="' + btnStyle(false) + '">' + totalPages + '</button>';
        }
        html += '<button onclick="PersonCheck.goToPage(' + (PC.page + 1) + ')" style="' + btnStyle(false) +
                (PC.page === totalPages ? 'opacity:0.4;cursor:not-allowed;' : '') + '"' + (PC.page === totalPages ? ' disabled' : '') + '>ถัดไป →</button>';
        html += '</div></div>';

        area.innerHTML = html;
        syncDetailWidth();
        renderModal();
    }

    // กล่องรายละเอียดกว้างเท่าพื้นที่ที่มองเห็นจริง แถบเลื่อนของมันจึงอยู่ในจอเสมอ
    function syncDetailWidth() {
        try {
            var sc = document.getElementById('pc-scroll');
            if (!sc || !sc.querySelectorAll) return;
            var w = sc.clientWidth - 6;
            if (w <= 0) return;
            var list = sc.querySelectorAll('.pc-detail');
            for (var i = 0; i < list.length; i++) {
                list[i].style.width = w + 'px';
                list[i].style.maxWidth = w + 'px';
            }
        } catch (e) { /* ไม่กระทบการแสดงผลส่วนอื่น */ }
    }

    // กล่องที่กางออกมาเลื่อนได้ทั้งแนวนอนและแนวตั้งในตัวเอง แถบเลื่อนแนวนอนจึงอยู่ท้ายกล่องเสมอ
    var PC_CSS =
        '.pc-detail{background:#e9f3fb;box-shadow:inset 0 0 0 1px #d8eaf7;}' +
        '.pc-detail-body{max-height:65vh;overflow:auto;padding-bottom:4px;' +
            'scrollbar-color:#3a74ad #d8eaf7;scrollbar-width:auto;}' +
        '.pc-detail-body::-webkit-scrollbar{height:20px;width:20px;}' +
        '.pc-detail-body::-webkit-scrollbar-track{background:#d8eaf7;border-radius:10px;}' +
        '.pc-detail-body::-webkit-scrollbar-thumb{background:#3a74ad;border-radius:10px;border:4px solid #d8eaf7;}' +
        '.pc-detail-body::-webkit-scrollbar-thumb:hover{background:#2c5c8f;}' +
        '.pc-detail-body::-webkit-scrollbar-corner{background:#d8eaf7;}' +
        '.pc-xscroll{overflow:visible;}' +
        '.pc-dtable{width:max-content;min-width:100%;border-collapse:collapse;font-size:12px;background:white;}' +
        '.pc-fix{padding:4px 6px;border:1px solid #cfe5fb;background:#f44336;white-space:nowrap;}' +
        '.pc-fix input{padding:4px 7px;border:2px solid #ffffff;border-radius:4px;font-size:12px;' +
            'background:#fff0f0;color:#b71c1c;font-weight:700;min-width:110px;}' +
        '.pc-fix button{margin-left:4px;padding:4px 9px;background:#ffffff;color:#c62828;border:none;' +
            'border-radius:4px;font-size:12px;font-weight:700;cursor:pointer;}' +
        '.pc-fix button:hover{background:#ffcdd2;}' +
        '.pc-modal-backdrop{position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(10,35,55,0.55);' +
            'z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;}' +
        '.pc-modal{background:#e9f3fb;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,0.35);' +
            'width:96vw;max-width:1700px;max-height:92vh;display:flex;flex-direction:column;overflow:hidden;}' +
        '.pc-modal-head{display:flex;align-items:center;justify-content:space-between;gap:16px;' +
            'padding:14px 18px;background:linear-gradient(135deg,#3a74ad,#4e8cc6);color:#ffffff;}' +
        '.pc-modal-close{background:rgba(255,255,255,0.18);color:#ffffff;border:none;border-radius:8px;' +
            'padding:7px 16px;font-size:14px;font-weight:700;cursor:pointer;white-space:nowrap;}' +
        '.pc-modal-close:hover{background:rgba(255,255,255,0.34);}' +
        '.pc-modal-body{flex:1;overflow:auto;}' +
        '.pc-modal-body .pc-detail-body{max-height:none;}';

    function injectStyles() {
        try {
            if (!document.createElement || document.getElementById('pc-styles')) return;
            var s = document.createElement('style');
            s.id = 'pc-styles';
            s.textContent = PC_CSS;
            (document.head || document.body || document.documentElement).appendChild(s);
        } catch (e) { /* ข้ามได้ */ }
    }

    // ปุ่มแก้ไขเดิมของหน้านั้น — วางไว้ในแถวหลักเลย ไม่ต้องกางรายละเอียดก่อนถึงจะกดได้
    function actionCell(person) {
        var parts = [], seen = {};
        person.entries.forEach(function (e) {
            var h = '';
            try { h = PC.cfg.rowActions(e.file, e.row) || ''; } catch (err) { h = ''; }
            if (h && !seen[h]) { seen[h] = 1; parts.push(h); }
        });
        return '<td onclick="event.stopPropagation()" style="padding:8px; border:1px solid #e9f3fb; white-space:nowrap;">' +
               (parts.length ? parts.join('<div style="height:4px;"></div>') : '<span style="color:#b0bec5;">–</span>') + '</td>';
    }

    // คอลัมน์รหัส — ผู้ป่วยในให้เห็น AN ควบคู่กับ VN ของวิสิตเดียวกัน
    function idCell(p) {
        var main = (p.id.indexOf('HN-') === 0) ? '-' : p.id;
        var an = p.an ? '<div style="font-size:11px; font-weight:600; color:#3a74ad;">AN ' + esc(p.an) + '</div>' : '';
        return '<td style="padding:8px; border:1px solid #e9f3fb; white-space:nowrap; font-weight:600;">' +
               '<span style="color:#3a74ad;">🔍</span> ' + esc(main) + an + '</td>';
    }

    function th(t) { return '<th style="padding:10px 8px; border:1px solid #e9f3fb; white-space:nowrap;">' + esc(t) + '</th>'; }
    function td(t, extra) { return '<td style="padding:8px; border:1px solid #e9f3fb; ' + (extra || '') + '">' + esc(t) + '</td>'; }

    // เนื้อหารายละเอียดรายแฟ้มของคนหนึ่ง ใช้แสดงใน popup
    function detailInner(person) {
        var groups = {};
        person.entries.forEach(function (e) { (groups[e.file] = groups[e.file] || []).push(e.row); });

        var inner = '<div class="pc-detail" style="padding:12px 14px;">' +
                    '<div class="pc-detail-body">';
        PC.cfg.files.forEach(function (file) {
            var rows = groups[file.key];
            if (!rows || !rows.length) return;
            var bad = rows.some(isBadRow);
            inner += '<div style="margin-bottom:14px;">' +
                '<div style="font-weight:700; color:' + (bad ? '#c62828' : '#3a74ad') + '; margin-bottom:6px;">' +
                (bad ? '🔴 ' : '✅ ') + esc(file.label) + ' <span style="font-weight:400; color:#78909c;">' + esc(file.code || '') + '</span>' +
                ' <span style="font-weight:400; color:#78909c;">(' + rows.length + ' รายการ)</span></div>';

            // คอลัมน์ของแฟ้มนี้ = ทุกฟิลด์ที่ไม่ใช่ check_ และไม่ใช่ตัวช่วยภายใน
            var cols = [];
            rows.forEach(function (r) {
                Object.keys(r).forEach(function (k) {
                    if (k.toLowerCase().indexOf('check_') === 0) return;
                    if (k.indexOf('_') === 0 || k === '__lc') return;
                    if (cols.indexOf(k) === -1) cols.push(k);
                });
            });

            // ปุ่มแก้ไขอยู่ที่แถวหลักแล้ว ตรงนี้จึงแสดงเฉพาะข้อมูล กัน id ของช่องกรอกซ้ำกันสองที่
            var editors = (PC.cfg.editors || {})[file.key] || {};
            var fmap = fieldMap(file.key);
            var hasAction = false;
            inner += '<div class="pc-xscroll"><table class="pc-dtable">' +
                     '<thead><tr style="background:#e9f3fb; color:#2c5c8f;">' +
                     cols.map(function (c) {
                         var ck = fmap.byValue[String(c).toLowerCase()];
                         var std = ck ? ck.slice(6) : '';
                         var head = (std && std.toLowerCase() !== String(c).toLowerCase()) ? (c + ' (' + std + ')') : c;
                         var desc = FIELD_INFO[String(std).toLowerCase()] || FIELD_INFO[String(c).toLowerCase()]
                                 || (PC.cfg.fieldLabels || {})[String(c).toLowerCase()] || '';
                         var tip = (std || c) + (desc ? ' — ' + desc : '')
                                 + '\nคอลัมน์จริงในฐานข้อมูล: ' + c
                                 + '\nแฟ้ม: ' + file.label
                                 + (editorFor(file.key, [c, std]) ? '\nแก้ไขได้เมื่อค่านี้ติดแดง' : '\nแก้ไขจากหน้านี้ไม่ได้');
                         return '<th title="' + esc(tip) + '" style="padding:6px 8px; border:1px solid #cfe5fb; white-space:nowrap;">' + esc(head) + '</th>';
                     }).join('') +
                     (hasAction ? '<th style="padding:6px 8px; border:1px solid #cfe5fb;">จัดการ</th>' : '') +
                     '</tr></thead><tbody>';

            rows.forEach(function (r) {
                var rowIdx = (PC.raw[file.key] || []).indexOf(r);
                inner += '<tr>';
                cols.forEach(function (c) {
                    var ck = fmap.byValue[String(c).toLowerCase()];
                    var chk = ck ? r[ck] : fld(r, 'check_' + c);
                    var isBad = (chk !== undefined && String(chk).toUpperCase() === 'N');
                    var v = r[c];

                    // ช่องที่ผิด + มีช่องทางบันทึกกลับ = แก้ได้ตรงนี้เลย พื้นแดงเหมือนในแถวหลัก
                    var std = ck ? ck.slice(6) : '';
                    var ed = editorFor(file.key, [c, std]);
                    if (isBad && ed && rowIdx >= 0) {
                        var id = 'pc-e-' + file.key + '-' + rowIdx + '-' + c;
                        inner += '<td class="pc-fix">' +
                            '<input id="' + esc(id) + '" value="' + esc(isEmpty(v) ? '' : v) + '">' +
                            '<button title="บันทึก" onclick="PersonCheck.saveCell(\'' + esc(file.key) + '\',' + rowIdx + ',\'' + esc(c) + '\')">💾</button>' +
                            '</td>';
                        return;
                    }

                    var st = 'padding:6px 8px; border:1px solid #cfe5fb; white-space:nowrap;';
                    var title = '';
                    if (isBad) {
                        st += ' background:#f44336; color:white; font-weight:600;';
                        title = ' title="ต้องแก้ไข — ฟิลด์นี้ยังไม่มีช่องทางบันทึกกลับจากหน้านี้ ต้องไปแก้ในโปรแกรมหลัก"';
                    }
                    inner += '<td' + title + ' style="' + st + '">' + esc(isEmpty(v) ? '-' : v) + '</td>';
                });
                if (hasAction) {
                    var act = '';
                    try { act = PC.cfg.rowActions(file.key, r) || ''; } catch (e) { act = ''; }
                    inner += '<td style="padding:6px 8px; border:1px solid #cfe5fb; white-space:nowrap;">' + act + '</td>';
                }
                inner += '</tr>';
            });
            inner += '</tbody></table></div></div>';
        });
        inner += '</div></div>';

        return inner;
    }

    /* ----------------------------------------------------------------- actions */

    PC.search = function () {
        var dateFrom = (document.getElementById('dateFrom') || {}).value;
        var dateTo = (document.getElementById('dateTo') || {}).value;
        if (!dateFrom || !dateTo) { alert('กรุณาเลือกวันที่เริ่มต้นและวันที่สิ้นสุด'); return Promise.resolve(); }

        var config = (typeof getDatabaseConfig === 'function') ? getDatabaseConfig() : null;
        if (!config) { alert('⚠️ ไม่พบการเชื่อมต่อฐานข้อมูล'); return Promise.resolve(); }

        var area = document.getElementById('content-area');
        var files = PC.cfg.files;
        var done = 0;
        function progress() {
            if (!area) return;
            area.innerHTML = '<div class="welcome-message"><h2>กำลังดึงข้อมูลทุกแฟ้ม...</h2>' +
                '<p>' + done + ' / ' + files.length + ' แฟ้ม</p></div>';
        }
        progress();

        PC.raw = {}; PC.failed = []; PC.expanded = {}; PC.page = 1; fieldMaps = {};
        // เลขรอบ: ถ้าผู้ใช้กดค้นหาซ้ำระหว่างรอบเก่ายังไม่เสร็จ ผลของรอบเก่าจะถูกทิ้ง
        // ไม่งั้นรายการ "ดึงข้อมูลไม่สำเร็จ" จะสะสมซ้ำชื่อแฟ้มเดิมหลายรอบ
        var runId = ++PC.runId;
        PC.anToVn = {}; PC.vnToAn = {}; PC.anToHn = {};

        // ตารางจับคู่ VN-AN ของวิสิตเดียวกัน (หน้าที่มีทั้งแฟ้ม OPD และ IPD ต้องใช้)
        // ส่งรหัสที่เจอจริงในข้อมูลไปให้จับคู่ แทนการอิงช่วงวันที่ เพราะการนอนมักเริ่มก่อนช่วงที่ค้นหา
        function fetchLink() {
            if (!PC.cfg.linkEndpoint) return Promise.resolve();
            var seen = {}, ids = [];
            PC.cfg.files.forEach(function (f) {
                (PC.raw[f.key] || []).forEach(function (row) {
                    var id = pick(row, PC.cfg.idFields.concat(['vn', 'an', 'seq']));
                    if (!id) return;
                    [id, baseAn(id)].forEach(function (v) {
                        if (v && !seen[v]) { seen[v] = 1; ids.push(v); }
                    });
                });
            });
            if (!ids.length) return Promise.resolve();
            var body = buildBody({}, config, dateFrom, dateTo);
            body.ids = ids;
            return fetch(window.API_BASE + PC.cfg.linkEndpoint, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            }).then(function (r) { return r.json(); }).then(function (j) {
                if (!j || !j.success || !Array.isArray(j.data)) return;
                j.data.forEach(function (x) {
                    PC.anToVn[x.an] = x.vn;
                    PC.anToHn[x.an] = x.hn;
                    if (!PC.vnToAn[x.vn]) PC.vnToAn[x.vn] = x.an;
                });
            }).catch(function () { /* จับคู่ไม่ได้ก็ยังแสดงข้อมูลได้ แค่ IPD จะแยกแถว */ });
        }

        return runPooled(files, 4, function (f) {
            return fetchFile(f, config, dateFrom, dateTo, runId).then(function () {
                if (runId === PC.runId) { done++; progress(); }
            });
        }).then(function () {
            if (runId !== PC.runId) return;      // มีรอบใหม่แซงไปแล้ว ไม่ต้องทำต่อ
            return fetchLink();
        }).then(function () {
            if (runId !== PC.runId) return;
            // ให้ตัวแปรข้อมูลเดิมของหน้าชี้มาที่ชุดเดียวกัน ฟังก์ชันแก้ไขเดิมจะหาแถวเจอและแก้ได้ตรงจุด
            // (ตัวแปรเดิมประกาศด้วย let จึงไม่อยู่บน window ต้องรับเป็น setter มาจากหน้านั้น)
            Object.keys(PC.cfg.globals || {}).forEach(function (fileKey) {
                var g = PC.cfg.globals[fileKey];
                var rows = PC.raw[fileKey] || [];
                try {
                    if (typeof g === 'function') g(rows);
                    else if (g && typeof g.set === 'function') g.set(rows);
                    else if (typeof g === 'string') window[g] = rows;
                } catch (e) { console.warn('sync globals ' + fileKey + ' failed', e); }
            });
            buildPersons();
            PC.searched = true;
            var needfix = PC.persons.filter(function (p) { return p.badFiles.length > 0; }).length;
            if (typeof updateStatistics === 'function') {
                updateStatistics(PC.persons.length, PC.persons.length - needfix, needfix);
            }
            render();
        });
    };

    /* ---------------------------------------------------- บันทึกค่าที่แก้ในเซลล์ */

    // ยิง API ของระบบเดิม แล้วโยน error ถ้าไม่สำเร็จ
    PC.post = function (endpoint, extra) {
        var cfg = (typeof getDatabaseConfig === 'function') ? getDatabaseConfig() : null;
        if (!cfg) return Promise.reject(new Error('ไม่พบการเชื่อมต่อฐานข้อมูล'));
        var body = {
            host: cfg.host, port: cfg.port, database: cfg.database,
            user: cfg.user, password: cfg.password, type: cfg.type
        };
        Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
        return fetch(window.API_BASE + endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        }).then(function (r) { return r.json(); }).then(function (j) {
            if (!j || !j.success) throw new Error((j && j.error) || 'บันทึกไม่สำเร็จ');
            return j;
        });
    };

    // แก้ค่าในตารางหลักผ่าน whitelist เดิมของ /api/fdh-update-field
    PC.updateMaster = function (table, pkField, pkValue, field, value) {
        if (isEmpty(pkValue)) return Promise.reject(new Error('ไม่พบคีย์ของรายการนี้ (' + pkField + ')'));
        return PC.post('/api/fdh-update-field', {
            table: table, pkField: pkField, pkValue: pkValue, field: field, value: value
        });
    };

    PC.get = function (row, name) { return fld(row, name); };

    // สร้างชุด editor ให้ทีเดียวทั้งตาราง
    //   table      ชื่อตารางปลายทาง (ต้องอยู่ใน whitelist ฝั่ง API)
    //   keyMap     { คอลัมน์คีย์ในตาราง : ชื่อฟิลด์ในแถวข้อมูล }  เช่น { vn: 'seq' }
    //   columnMap  { ชื่อฟิลด์ที่แสดงในตาราง : คอลัมน์จริงที่จะเขียน } เช่น { btemp: 'temperature' }
    PC.tableEditor = function (table, keyMap, columnMap) {
        var out = {};
        Object.keys(columnMap).forEach(function (display) {
            out[display] = function (row, value) {
                var keys = {}, missing = [];
                Object.keys(keyMap).forEach(function (col) {
                    var v = fld(row, keyMap[col]);
                    // AN ของเคสผ่าตัดวันเดียวมีคำนำหน้า ODS ต้องตัดออกก่อนใช้เป็นคีย์
                    if (col === 'an') v = baseAn(v);
                    if (isEmpty(v)) missing.push(col); else keys[col] = String(v).trim();
                });
                if (missing.length) {
                    return Promise.reject(new Error('แถวนี้ไม่มีคีย์ ' + missing.join(', ') + ' จึงบันทึกจากหน้านี้ไม่ได้'));
                }
                return PC.post('/api/update-row-field', {
                    table: table, keys: keys, field: columnMap[display], value: value
                });
            };
        });
        return out;
    };

    function setCheckValue(row, field, v) {
        var target = 'check_' + String(field).toLowerCase();
        Object.keys(row).forEach(function (k) { if (k.toLowerCase() === target) row[k] = v; });
    }

    PC.saveCell = function (fileKey, rowIdx, field) {
        var row = (PC.raw[fileKey] || [])[rowIdx];
        var ed = editorFor(fileKey, [field]);
        var el = document.getElementById('pc-e-' + fileKey + '-' + rowIdx + '-' + field);
        if (!row || !ed || !el) { alert('⚠️ ไม่พบรายการที่จะบันทึก'); return; }

        var value = el.value.trim();
        var btn = el.nextElementSibling;
        if (btn) { btn.disabled = true; btn.textContent = '⏳'; }

        Promise.resolve(ed(row, value)).then(function () {
            row[field] = value;
            setCheckValue(row, field, value === '' ? 'N' : 'Y');
            try { delete row.__lc; } catch (e) { /* ข้ามได้ */ }
            buildPersons();
            render();
        }).catch(function (err) {
            if (btn) { btn.disabled = false; btn.textContent = '💾'; }
            alert('❌ บันทึกไม่สำเร็จ: ' + err.message);
        });
    };

    // เปิด popup รายละเอียดของคนที่เลือก (ของเดิมคือกางแถวในตาราง)
    PC.openDetail = function (id) {
        PC.openId = id;
        renderModal();
    };

    PC.closeDetail = function () {
        PC.openId = null;
        var root = document.getElementById('pc-modal-root');
        if (root) root.parentNode.removeChild(root);
    };

    // ชื่อเดิม เผื่อมีที่ไหนเรียกอยู่
    PC.toggle = function (id) { PC.openDetail(id); };

    function findPerson(id) {
        var found = null;
        PC.persons.forEach(function (p) { if (String(p.id) === String(id)) found = p; });
        return found;
    }

    function renderModal() {
        if (!PC.openId) return;
        var p = findPerson(PC.openId);
        if (!p) { PC.closeDetail(); return; }

        var root = document.getElementById('pc-modal-root');
        if (!root) {
            root = document.createElement('div');
            root.id = 'pc-modal-root';
            (document.body || document.documentElement).appendChild(root);
        }

        var badge = p.badFiles.length
            ? '<span style="background:#ffebee;color:#c62828;border-radius:12px;padding:3px 10px;font-size:12px;font-weight:700;">ต้องแก้ ' + p.badFiles.length + ' แฟ้ม</span>'
            : '<span style="background:#e8f5e9;color:#2e7d32;border-radius:12px;padding:3px 10px;font-size:12px;font-weight:700;">ผ่านทุกแฟ้ม</span>';

        root.innerHTML =
            '<div class="pc-modal-backdrop" onclick="if(event.target===this)PersonCheck.closeDetail()">' +
              '<div class="pc-modal">' +
                '<div class="pc-modal-head">' +
                  '<div>' +
                    '<div style="font-size:17px;font-weight:700;">' + esc(p.name || '(ไม่ระบุชื่อ)') + '</div>' +
                    '<div style="font-size:13px;opacity:.92;margin-top:2px;">HN ' + esc(p.hn || '-') +
                      ' · ' + esc(PC.cfg.idLabel) + ' ' + esc(p.id.indexOf('HN-') === 0 ? '-' : p.id) +
                      (p.an ? ' · AN ' + esc(p.an) : '') +
                      (p.date ? ' · ' + esc(p.date) : '') + '</div>' +
                  '</div>' +
                  '<div style="display:flex;align-items:center;gap:12px;">' + badge +
                    '<button class="pc-modal-close" onclick="PersonCheck.closeDetail()">✕ ปิด</button>' +
                  '</div>' +
                '</div>' +
                '<div class="pc-modal-body">' + detailInner(p) + '</div>' +
              '</div>' +
            '</div>';
    }

    PC.goToPage = function (page) {
        var total = visiblePersons().length;
        var totalPages = Math.max(1, Math.ceil(total / PC.rowsPerPage));
        if (page < 1 || page > totalPages) return;
        PC.page = page;
        render();
        var area = document.getElementById('content-area');
        if (area) area.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    PC.changeRowsPerPage = function (v) { PC.rowsPerPage = parseInt(v, 10) || 20; PC.page = 1; render(); };

    PC.rerender = function () { PC.page = 1; render(); };

    PC.exportExcel = function () {
        var data = visiblePersons();
        if (!data.length) { alert('ไม่มีข้อมูลที่จะ export\nกรุณาค้นหาข้อมูลก่อน'); return; }
        var flat = data.map(function (p) {
            var o = {};
            o['HN'] = p.hn;
            o[PC.cfg.idLabel] = p.id.indexOf('HN-') === 0 ? '' : p.id;
            o['ชื่อ-สกุล'] = p.name;
            o['วันที่'] = p.date;
            PC.columns.forEach(function (c) {
                var cell = cellFor(p, c);
                o[c.label] = cell.present ? cell.vals.join(' | ') : '';
            });
            o['แฟ้มที่ต้องแก้ไข'] = p.badFiles.map(fileLabel).join(', ');
            return o;
        });
        if (typeof window.exportToExcel === 'function') window.exportToExcel(flat, 'ตรวจสอบรายคน');
        else alert('ไม่พบฟังก์ชัน export ของหน้านี้');
    };

    /* -------------------------------------------------------------------- init */

    PC.init = function (cfg) {
        PC.cfg = {
            files: cfg.files || [],
            idFields: cfg.idFields || ['vn', 'an'],
            idLabel: cfg.idLabel || 'VN',
            rowActions: cfg.rowActions || null,
            editors: normalizeEditors(cfg.editors),  // fileKey -> { ฟิลด์(ตัวพิมพ์เล็ก): function(row, value) -> Promise }
            extraBody: cfg.extraBody || null,        // พารามิเตอร์เพิ่มที่ทุกแฟ้มของหน้านี้ต้องส่ง
            linkEndpoint: cfg.linkEndpoint || null,  // endpoint จับคู่ VN-AN (หน้าที่มีทั้งแฟ้ม OPD และ IPD)
            globals: cfg.globals || {},              // fileKey -> setter ของตัวแปรข้อมูลเดิมในหน้า
            renderOverrides: cfg.renderOverrides || []
        };

        // ---------- เก็บของเดิมของหน้าไว้ก่อน จะได้สลับกลับไปโหมดรายแฟ้มได้ ----------
        // ต้องเก็บก่อนทับ ไม่งั้นฟังก์ชันเดิมจะหายไปเลย
        PC.orig = {
            searchData: window.searchData,
            rerender: window.rerenderCurrentMenu,
            exportExcel: window.exportCurrentToExcel,
            fileView: window.currentFileView || 'all',
            renders: {}
        };
        PC.cfg.renderOverrides.forEach(function (name) { PC.orig.renders[name] = window[name]; });

        // ---------- โหมดรายคน: ให้ฟังก์ชันกลางของหน้าชี้มาที่ตารางรวม ----------
        function installPersonFns() {
            window.currentFileView = 'person';
            window.searchData = function () { return PC.search(); };
            window.rerenderCurrentMenu = function () { PC.rerender(); };
            window.exportCurrentToExcel = function () { PC.exportExcel(); };
            // ฟังก์ชันแก้ไขเดิมของแต่ละหน้าจบด้วยการเรียก renderXxxTable()
            // จับมาชี้ที่ตารางรวมแทน ข้อมูลจึงอัปเดตในหน้าเดียวกันโดยไม่เด้งกลับไปตารางเก่า
            PC.cfg.renderOverrides.forEach(function (name) {
                window[name] = function () { render(); };
            });
        }

        // ---------- โหมดรายแฟ้ม: คืนฟังก์ชันเดิมของหน้าทั้งหมด ----------
        function restoreFileFns() {
            window.searchData = PC.orig.searchData;
            window.rerenderCurrentMenu = PC.orig.rerender;
            window.exportCurrentToExcel = PC.orig.exportExcel;
            Object.keys(PC.orig.renders).forEach(function (n) { window[n] = PC.orig.renders[n]; });
            if (window.currentFileView === 'person') window.currentFileView = PC.orig.fileView;
        }

        // เมนูด้านซ้าย: โหมดรายคนซ่อนทิ้งให้เนื้อหาเต็มความกว้าง โหมดรายแฟ้มเอากลับมา
        function setSidebar(show) {
            var sb = document.querySelector('.left-sidebar');
            if (sb) sb.style.display = show ? '' : 'none';
            var rc = document.querySelector('.right-content');
            if (rc) {
                rc.style.width = show ? '' : '100%';
                rc.style.flex = show ? '' : '1 1 100%';
                rc.style.maxWidth = show ? '' : '100%';
            }
            var ml = document.querySelector('.main-layout');
            if (ml) ml.style.display = show ? '' : 'block';
        }

        // จำโหมดแยกตามหน้า กองทุนหนึ่งตั้งรายแฟ้มไว้ อีกกองทุนยังเป็นรายคนได้
        function modeKey() { return 'preex-check-mode:' + location.pathname; }

        PC.setMode = function (mode, fromUser) {
            PC.mode = (mode === 'file') ? 'file' : 'person';
            try { localStorage.setItem(modeKey(), PC.mode); } catch (e) { /* ข้ามได้ */ }
            var cb = document.getElementById('pc-mode-file');
            if (cb) cb.checked = (PC.mode === 'file');

            if (PC.mode === 'file') {
                restoreFileFns();
                setSidebar(true);
                if (fromUser) {
                    var area = document.getElementById('content-area');
                    if (area) area.innerHTML =
                        '<div class="welcome-message"><h2>โหมดตรวจรายแฟ้ม</h2>' +
                        '<p>เลือกแฟ้มที่ต้องการตรวจจากเมนูด้านซ้าย</p></div>';
                }
            } else {
                installPersonFns();
                setSidebar(false);
                render();
            }
        };

        // ติ๊กเลือกโหมด วางไว้ข้าง 'แสดงเฉพาะที่ต้องแก้ไข' ที่มีอยู่แล้วทุกหน้า
        function injectModeToggle() {
            try {
                var box = document.getElementById('show-errors-only');
                if (!box || document.getElementById('pc-mode-file')) return;
                var label = (box.closest && box.closest('label')) || box.parentNode;
                if (!label || !label.parentNode) return;
                var wrap = document.createElement('label');
                wrap.setAttribute('style', 'display:flex;align-items:center;gap:8px;cursor:pointer;' +
                    'font-size:14px;color:#3a74ad;font-weight:600;white-space:nowrap;');
                wrap.innerHTML = '<input type="checkbox" id="pc-mode-file" ' +
                    'style="width:16px;height:16px;cursor:pointer;accent-color:#3a74ad;">ตรวจรายแฟ้ม (แบบเดิม)';
                label.parentNode.insertBefore(wrap, label.nextSibling);
                var cb = wrap.querySelector('#pc-mode-file');
                cb.checked = (PC.mode === 'file');
                cb.addEventListener('change', function () {
                    PC.setMode(cb.checked ? 'file' : 'person', true);
                });
            } catch (e) { /* ไม่มีช่องให้เกาะก็ยังใช้โหมดรายคนได้ตามปกติ */ }
        }

        // อ่านโหมดที่เคยเลือกไว้
        try {
            PC.mode = (localStorage.getItem(modeKey()) === 'file') ? 'file' : 'person';
        } catch (e) { PC.mode = 'person'; }

        try { window.addEventListener('resize', syncDetailWidth); } catch (e) { /* ข้ามได้ */ }

        // ติ๊ก/เอาติ๊กออกที่ "แสดงเฉพาะที่ต้องแก้ไข" ให้วาดตารางใหม่ทันที
        // ผูกไว้เองด้วย เผื่อ onchange เดิมในหน้าถูกเปลี่ยนหรือหลุดไป
        function bindErrorFilter() {
            try {
                var box = document.getElementById('show-errors-only');
                if (!box || box.__pcBound) return;
                box.__pcBound = true;
                box.addEventListener('change', function () {
                    if (PC.mode === 'file') return;   // โหมดรายแฟ้มใช้ตัวกรองเดิมของหน้า
                    PC.page = 1;
                    // ยังไม่เคยค้นหา แต่กรอกวันที่ไว้แล้ว -> ค้นหาให้เลย จะได้เห็นผลทันที
                    if (!PC.searched) {
                        var f = document.getElementById('dateFrom'), t2 = document.getElementById('dateTo');
                        if (f && t2 && f.value && t2.value) { PC.search(); return; }
                    }
                    render();
                });
            } catch (e) { /* ข้ามได้ */ }
        }
        try {
            document.addEventListener('keydown', function (ev) {
                if (ev.key === 'Escape' && PC.openId) PC.closeDetail();
            });
        } catch (e) { /* ข้ามได้ */ }

        function start() {
            injectStyles();
            bindErrorFilter();
            injectModeToggle();
            PC.setMode(PC.mode, false);   // โหมดรายคนจะวาดตารางให้เอง
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', start);
        } else {
            start();
        }
    };
})();

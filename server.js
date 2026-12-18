// ============================================================
// SMR - Student Mark Recognition
// Express server + image upload + Supabase Storage + Windows scanner (WIA)
// Built by Teshome Ayenew - 3rd-year Computer Science student, Bahir Dar University
// Run: node server.js
// Open: http://localhost:5000
// ============================================================

'use strict';

require('dotenv').config();

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const { createClient } = require('@supabase/supabase-js');

const app = express();

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';

const ROOT = fs.existsSync(path.join(__dirname, 'public'))
    ? path.join(__dirname, 'public')
    : __dirname;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const STORAGE_BUCKET = process.env.SMR_STORAGE_BUCKET || 'smr-scans';
// Bucket used by index.html for the exam paper photos
const ANSWER_BUCKET = process.env.SMR_ANSWER_BUCKET || 'answer-sheets';

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Missing Supabase configuration in .env');
    process.exit(1);
}

// Supabase clients
const supabaseAuth = createClient(
    SUPABASE_URL,
    SUPABASE_ANON_KEY
);

const supabaseAdmin = createClient(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    {
        auth: {
            autoRefreshToken: false,
            persistSession: false
        }
    }
);

// ============================================================
// SECURITY
// ============================================================

app.disable('x-powered-by');

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
        'Permissions-Policy',
        'camera=(self), microphone=(), geolocation=()'
    );
    next();
});

app.use(express.json({ limit: '1mb' }));

// ============================================================
// IMAGE UPLOAD CONFIGURATION
// ============================================================

const allowedTypes = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp'
};

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 15 * 1024 * 1024,
        files: 30
    },
    fileFilter: (req, file, callback) => {
        if (!allowedTypes[file.mimetype]) {
            return callback(
                new Error('Only JPG, PNG and WEBP images are allowed.')
            );
        }

        callback(null, true);
    }
});

// ============================================================
// AUTHENTICATION
// ============================================================

async function requireTeacher(req, res, next) {
    try {
        const authorization = req.headers.authorization || '';

        if (!authorization.startsWith('Bearer ')) {
            return res.status(401).json({
                success: false,
                message: 'Please log in first.'
            });
        }

        const token = authorization.substring(7);

        const {
            data: { user },
            error
        } = await supabaseAuth.auth.getUser(token);

        if (error || !user) {
            return res.status(401).json({
                success: false,
                message: 'Your login session is invalid or expired.'
            });
        }

        const { data: profile, error: profileError } =
            await supabaseAdmin
                .from('profiles')
                .select('id, role')
                .eq('id', user.id)
                .maybeSingle();

        if (profileError) {
            console.error('Profile error:', profileError);
            return res.status(500).json({
                success: false,
                message: 'Could not verify your account.'
            });
        }

        if (!profile || !['teacher', 'admin'].includes(profile.role)) {
            return res.status(403).json({
                success: false,
                message: 'Teacher or administrator access required.'
            });
        }

        req.user = user;
        req.profile = profile;

        next();

    } catch (error) {
        console.error('Authentication error:', error);

        res.status(500).json({
            success: false,
            message: 'Authentication failed.'
        });
    }
}

// ============================================================
// HEALTH CHECK
// ============================================================

app.get('/health', (req, res) => {
    res.json({
        ok: true,
        app: 'SMR',
        message: 'SMR server is running.',
        author: 'Teshome Ayenew - Bahir Dar University',
        time: new Date().toISOString()
    });
});

// ============================================================
// UPLOAD EXAM PAPER / CAMERA PHOTO / SCANNED IMAGE
// ============================================================

app.post(
    '/api/scans',
    requireTeacher,
    upload.single('examImage'),
    async (req, res) => {
        try {
            const examId = req.body.examId;

            if (!examId || !req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'Exam ID and examination image are required.'
                });
            }

            // Verify that the exam exists and belongs to this teacher.
            const { data: exam, error: examError } =
                await supabaseAdmin
                    .from('exams')
                    .select('id, teacher_id')
                    .eq('id', examId)
                    .maybeSingle();

            if (examError) {
                console.error('Exam lookup error:', examError);

                return res.status(500).json({
                    success: false,
                    message: 'Could not verify the selected exam.'
                });
            }

            if (
                !exam ||
                (
                    exam.teacher_id !== req.user.id &&
                    req.profile.role !== 'admin'
                )
            ) {
                return res.status(403).json({
                    success: false,
                    message: 'You cannot upload papers for this exam.'
                });
            }

            const extension = allowedTypes[req.file.mimetype];
            const fileName = crypto.randomUUID() + '.' + extension;

            const storagePath =
                req.user.id + '/' + examId + '/' + fileName;

            // Upload to private Supabase Storage.
            const { data, error } = await supabaseAdmin.storage
                .from(STORAGE_BUCKET)
                .upload(storagePath, req.file.buffer, {
                    contentType: req.file.mimetype,
                    upsert: false
                });

            if (error) {
                console.error('Storage upload error:', error);

                return res.status(500).json({
                    success: false,
                    message: 'Image upload failed.',
                    error: error.message
                });
            }

            res.status(201).json({
                success: true,
                message: 'Examination image uploaded successfully.',
                scan: {
                    examId: examId,
                    storagePath: data.path,
                    fileName: fileName,
                    size: req.file.size,
                    type: req.file.mimetype
                }
            });

        } catch (error) {
            console.error('Scan upload error:', error);

            res.status(500).json({
                success: false,
                message: 'An unexpected upload error occurred.'
            });
        }
    }
);

// ============================================================
// DELETE A SUBMISSION (paper) + its answers + its image files
// This is the route the "Delete" button calls.
// ============================================================

// Turns a Supabase public URL into the file path inside the bucket.
function storagePathFromUrl(url) {
    const text = String(url || '');
    const marker = '/' + ANSWER_BUCKET + '/';
    const i = text.indexOf(marker);
    if (i === -1) return null;

    const rest = text.substring(i + marker.length).split('?')[0];

    try {
        return decodeURIComponent(rest);
    } catch (e) {
        return rest;
    }
}

app.delete('/api/submissions/:id', requireTeacher, async (req, res) => {
    try {
        const id = String(req.params.id || '');

        if (!/^[0-9a-fA-F-]{20,64}$/.test(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid paper ID.'
            });
        }

        const { data: sub, error: findError } = await supabaseAdmin
            .from('submissions')
            .select('id, teacher_id, pages, storage_path')
            .eq('id', id)
            .maybeSingle();

        if (findError) {
            console.error('Submission lookup error:', findError);
            return res.status(500).json({
                success: false,
                message: 'Could not look up this paper.'
            });
        }

        if (!sub) {
            return res.status(404).json({
                success: false,
                message: 'Paper not found (it may already be deleted).'
            });
        }

        if (sub.teacher_id !== req.user.id && req.profile.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'You cannot delete this paper.'
            });
        }

        // 1) delete the answers
        const delAnswers = await supabaseAdmin
            .from('submission_answers')
            .delete()
            .eq('submission_id', id);

        if (delAnswers.error) {
            console.error('Delete answers error:', delAnswers.error);
            return res.status(500).json({
                success: false,
                message: 'Could not delete the answers: ' + delAnswers.error.message
            });
        }

        // 2) delete the submission row
        const delSub = await supabaseAdmin
            .from('submissions')
            .delete()
            .eq('id', id);

        if (delSub.error) {
            console.error('Delete submission error:', delSub.error);
            return res.status(500).json({
                success: false,
                message: 'Could not delete the paper: ' + delSub.error.message
            });
        }

        // 3) delete the image files (best effort, never fails the request)
        try {
            const urls = [];
            if (Array.isArray(sub.pages)) sub.pages.forEach((p) => urls.push(p));
            if (sub.storage_path) urls.push(sub.storage_path);

            const paths = Array.from(new Set(
                urls.map(storagePathFromUrl).filter(Boolean)
            ));

            if (paths.length > 0) {
                const rm = await supabaseAdmin.storage
                    .from(ANSWER_BUCKET)
                    .remove(paths);

                if (rm.error) {
                    console.warn('Storage cleanup warning:', rm.error.message);
                }
            }
        } catch (cleanupError) {
            console.warn('Storage cleanup failed:', cleanupError.message);
        }

        res.json({ success: true, message: 'Paper deleted.' });

    } catch (error) {
        console.error('Delete submission error:', error);
        res.status(500).json({
            success: false,
            message: 'An unexpected error occurred while deleting.'
        });
    }
});

// ============================================================
// SCANNER (Windows WIA) - uses a scanner plugged into THIS computer
//
//   GET  /api/scanner/devices
//   POST /api/scanner/scan   { deviceId, source: flatbed|feeder|dialog, dpi }
//
// Run "node server.js" on the computer that has the scanner and keep it open.
// The website may be opened from another address (for example Vercel), so these
// routes send CORS headers for the origins listed in ALLOWED_ORIGINS.
// Add more with:  SMR_ALLOWED_ORIGINS=https://a.com,https://b.com  in .env
// ============================================================

const ALLOWED_ORIGINS = (process.env.SMR_ALLOWED_ORIGINS || [
    'https://smr-ethiopian-exam-system.vercel.app',
    'http://localhost:' + PORT,
    'http://127.0.0.1:' + PORT
].join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function scannerCors(req, res, next) {
    const origin = req.headers.origin;

    if (origin) {
        let sameHost = false;
        try { sameHost = new URL(origin).host === req.headers.host; } catch (e) { sameHost = false; }

        if (!sameHost && !ALLOWED_ORIGINS.includes(origin)) {
            return res.status(403).json({
                success: false,
                message: 'This website address is not allowed to use the scanner. Add it to SMR_ALLOWED_ORIGINS in .env.'
            });
        }

        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        // Chrome asks this when a public website talks to a server on this computer
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
}

app.use('/api/scanner', scannerCors);

// PowerShell script that talks to the scanner through Windows Image Acquisition (WIA).
// Kept in plain ASCII on purpose (Windows PowerShell reads .ps1 files as ANSI).
const SCAN_SCRIPT = [
    'param(',
    '  [string]$Action = "list",',
    '  [string]$DeviceId = "",',
    '  [string]$Source = "flatbed",',
    '  [int]$Dpi = 200,',
    '  [string]$OutDir = ""',
    ')',
    '$ErrorActionPreference = "Stop"',
    '$jpeg = "{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}"',
    'function Out-Json($obj) { Write-Output ("SMRJSON:" + ($obj | ConvertTo-Json -Compress -Depth 5)) }',
    'try {',
    '  if ($Action -eq "list") {',
    '    $dm = New-Object -ComObject WIA.DeviceManager',
    '    $list = @()',
    '    foreach ($info in $dm.DeviceInfos) {',
    '      if ($info.Type -eq 1) {',
    '        $name = "Scanner"',
    '        try { $name = [string]$info.Properties.Item("Name").Value } catch { }',
    '        $list += @{ id = [string]$info.DeviceID; name = $name }',
    '      }',
    '    }',
    '    Out-Json @{ ok = $true; devices = @($list) }',
    '    exit 0',
    '  }',
    '  if ($Action -eq "scan") {',
    '    if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }',
    '    $files = @()',
    '    if ($Source -eq "dialog") {',
    '      $cd = New-Object -ComObject WIA.CommonDialog',
    '      $img = $cd.ShowAcquireImage(1, 1, 131072, $jpeg, $true, $true, $false)',
    '      if ($img -ne $null) {',
    '        $p = Join-Path $OutDir "page1.jpg"',
    '        $img.SaveFile($p)',
    '        $files += $p',
    '      }',
    '      Out-Json @{ ok = $true; files = @($files) }',
    '      exit 0',
    '    }',
    '    $dm = New-Object -ComObject WIA.DeviceManager',
    '    $target = $null',
    '    foreach ($info in $dm.DeviceInfos) {',
    '      if ($info.Type -ne 1) { continue }',
    '      if ($DeviceId -eq "" -or [string]$info.DeviceID -eq $DeviceId) { $target = $info; break }',
    '    }',
    '    if ($target -eq $null) { throw "No scanner was found. Check the USB cable, the power and the scanner driver." }',
    '    $dev = $target.Connect()',
    '    $useFeeder = ($Source -eq "feeder")',
    '    try { if ($useFeeder) { $dev.Properties.Item("3088").Value = 1 } else { $dev.Properties.Item("3088").Value = 2 } } catch { }',
    '    $page = 0',
    '    while ($true) {',
    '      try {',
    '        $item = $dev.Items.Item(1)',
    '        try { $item.Properties.Item("6146").Value = 1 } catch { }',
    '        try { $item.Properties.Item("6147").Value = $Dpi } catch { }',
    '        try { $item.Properties.Item("6148").Value = $Dpi } catch { }',
    '        $img = $item.Transfer($jpeg)',
    '      } catch {',
    '        if ($useFeeder -and $page -gt 0) { break }',
    '        throw',
    '      }',
    '      $page++',
    '      $p = Join-Path $OutDir ("page" + $page + ".jpg")',
    '      if (Test-Path $p) { Remove-Item $p -Force }',
    '      $img.SaveFile($p)',
    '      $files += $p',
    '      if (-not $useFeeder) { break }',
    '      if ($page -ge 60) { break }',
    '    }',
    '    Out-Json @{ ok = $true; files = @($files) }',
    '    exit 0',
    '  }',
    '  Out-Json @{ ok = $false; error = "Unknown action"; code = "0" }',
    '  exit 1',
    '} catch {',
    '  $code = $_.Exception.HResult',
    '  $msg = $_.Exception.Message',
    '  if ($_.Exception.InnerException -ne $null) { $code = $_.Exception.InnerException.HResult; $msg = $_.Exception.InnerException.Message }',
    '  Out-Json @{ ok = $false; error = [string]$msg; code = [string]$code }',
    '  exit 1',
    '}'
].join('\r\n');

const SCAN_SCRIPT_PATH = path.join(os.tmpdir(), 'smr-wia-scan.ps1');

// Windows WIA error codes -> plain language
const WIA_ERRORS = {};
WIA_ERRORS[0x80210002 | 0] = 'Paper jam in the scanner. Clear the jam and try again.';
WIA_ERRORS[0x80210003 | 0] = 'The document feeder is empty. Put the papers in the feeder and try again.';
WIA_ERRORS[0x80210005 | 0] = 'The scanner is offline. Switch it on and check the cable.';
WIA_ERRORS[0x80210006 | 0] = 'The scanner is busy. Wait a moment and try again.';
WIA_ERRORS[0x80210015 | 0] = 'No scanner is connected. Check the USB cable, the power and the scanner driver.';
WIA_ERRORS[0x80210016 | 0] = 'The scanner cover is open. Close it and try again.';

function friendlyScannerError(error) {
    if (error && error.hresult && WIA_ERRORS[error.hresult]) {
        return WIA_ERRORS[error.hresult];
    }
    return (error && error.message) ? error.message : 'The scanner failed.';
}

function runScannerScript(args, timeoutMs, showWindow) {
    return new Promise((resolve, reject) => {
        try {
            fs.writeFileSync(SCAN_SCRIPT_PATH, SCAN_SCRIPT, 'ascii');
        } catch (writeError) {
            return reject(new Error('Could not prepare the scanner script: ' + writeError.message));
        }

        execFile(
            'powershell.exe',
            ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCAN_SCRIPT_PATH].concat(args),
            {
                timeout: timeoutMs,
                maxBuffer: 20 * 1024 * 1024,
                windowsHide: !showWindow
            },
            (error, stdout, stderr) => {
                const line = String(stdout || '')
                    .split(/\r?\n/)
                    .filter((l) => l.indexOf('SMRJSON:') === 0)
                    .pop();

                let parsed = null;
                if (line) {
                    try { parsed = JSON.parse(line.substring(8)); } catch (e) { parsed = null; }
                }

                if (parsed && parsed.ok) return resolve(parsed);

                const message =
                    (parsed && parsed.error) ||
                    (error && error.killed ? 'The scanner took too long and was stopped.' : '') ||
                    String(stderr || '').trim() ||
                    (error && error.message) ||
                    'The scanner script failed.';

                const failure = new Error(message);
                failure.hresult = parsed && parsed.code ? Number(parsed.code) : 0;
                reject(failure);
            }
        );
    });
}

let scannerBusy = false;

app.get('/api/scanner/devices', requireTeacher, async (req, res) => {
    if (process.platform !== 'win32') {
        return res.json({
            success: true,
            supported: false,
            platform: process.platform,
            devices: [],
            message: 'Scanner support needs Windows (WIA). This server is running on ' + process.platform + '.'
        });
    }

    try {
        const out = await runScannerScript(['-Action', 'list'], 30000, false);
        let devices = out.devices || [];
        if (!Array.isArray(devices)) devices = [devices];

        res.json({ success: true, supported: true, devices: devices });
    } catch (error) {
        console.error('Scanner list error:', error.message);
        res.status(500).json({ success: false, message: friendlyScannerError(error) });
    }
});

app.post('/api/scanner/scan', requireTeacher, async (req, res) => {
    if (process.platform !== 'win32') {
        return res.status(400).json({
            success: false,
            message: 'Scanner support needs Windows (WIA). This server is running on ' + process.platform + '.'
        });
    }

    if (scannerBusy) {
        return res.status(409).json({
            success: false,
            message: 'The scanner is already in use. Wait for the current scan to finish.'
        });
    }

    const body = req.body || {};
    const source = ['flatbed', 'feeder', 'dialog'].includes(body.source) ? body.source : 'flatbed';
    const dpi = Math.min(600, Math.max(75, parseInt(body.dpi, 10) || 200));
    const deviceId = String(body.deviceId || '');

    if (deviceId.length > 300 || /["\r\n]/.test(deviceId)) {
        return res.status(400).json({ success: false, message: 'Invalid scanner ID.' });
    }

    let outDir = '';

    try {
        outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-scan-'));
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Could not create a temporary folder for the scan.' });
    }

    scannerBusy = true;

    try {
        const args = ['-Action', 'scan', '-Source', source, '-Dpi', String(dpi), '-OutDir', outDir];
        if (deviceId) args.push('-DeviceId', deviceId);

        const out = await runScannerScript(
            args,
            source === 'flatbed' ? 180000 : 600000,
            source === 'dialog'
        );

        let files = out.files || [];
        if (!Array.isArray(files)) files = [files];

        const root = path.resolve(outDir);
        const pages = files
            .slice(0, 60)
            .filter((f) => path.resolve(String(f)).indexOf(root) === 0)
            .map((f) => 'data:image/jpeg;base64,' + fs.readFileSync(f).toString('base64'));

        res.json({ success: true, count: pages.length, pages: pages });

    } catch (error) {
        console.error('Scan error:', error.message);
        res.status(500).json({ success: false, message: friendlyScannerError(error) });

    } finally {
        scannerBusy = false;
        try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
});

// Any other /api route that does not exist: answer in JSON, not plain text
app.use('/api', (req, res) => {
    res.status(404).json({
        success: false,
        message: 'API route not found: ' + req.method + ' ' + req.originalUrl
    });
});

// ============================================================
// STATIC WEBSITE
// ============================================================

const blockedNames = new Set([
    'server.js',
    'package.json',
    'package-lock.json',
    '.env',
    '.gitignore',
    'smr-database-fixes.sql'
]);

app.use((req, res, next) => {
    let requestedName = '';

    try {
        requestedName = path.basename(
            decodeURIComponent(req.path)
        ).toLowerCase();
    } catch (e) {
        return res.status(400).send('Bad request');
    }

    if (
        requestedName.startsWith('.') ||
        blockedNames.has(requestedName) ||
        req.path.split('/').includes('node_modules')
    ) {
        return res.status(404).send('Not found');
    }

    next();
});

app.use(express.static(ROOT, {
    index: 'index.html',
    dotfiles: 'deny',
    etag: true,
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        if (path.extname(filePath).toLowerCase() === '.html') {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Legacy routes
const legacyRoutes = {
    '/login.html': '/#login',
    '/register.html': '/#register',
    '/admin.html': '/#admin',
    '/teacher.html': '/#teacher',
    '/student.html': '/#student'
};

app.get(Object.keys(legacyRoutes), (req, res) => {
    res.redirect(302, legacyRoutes[req.path]);
});

// Not found
app.use((req, res) => {
    res.status(404).send('Page or API route not found.');
});

// ============================================================
// ERROR HANDLER
// ============================================================

app.use((error, req, res, next) => {
    console.error('Server error:', error);

    if (error instanceof multer.MulterError) {
        return res.status(400).json({
            success: false,
            message: error.code === 'LIMIT_FILE_SIZE'
                ? 'Image must not exceed 15 MB.'
                : 'Image upload limit exceeded.'
        });
    }

    res.status(400).json({
        success: false,
        message: error.message || 'Request failed.'
    });
});

// ============================================================
// START SERVER
// ============================================================

const server = app.listen(PORT, HOST, () => {
    console.log('========================================');
    console.log(' SMR SERVER RUNNING');
    console.log('========================================');
    console.log(' Local:  http://localhost:' + PORT);
    console.log(' Health: http://localhost:' + PORT + '/health');
    console.log(' Upload: POST   /api/scans');
    console.log(' Delete: DELETE /api/submissions/:id');
    console.log(' Scanner: GET /api/scanner/devices , POST /api/scanner/scan (Windows)');
    console.log(' Built by Teshome Ayenew - Bahir Dar University');
    console.log('========================================');

    if (!fs.existsSync(path.join(ROOT, 'index.html'))) {
        console.warn('WARNING: index.html was not found in ' + ROOT);
    }
});

server.on('error', (error) => {
    console.error('Server startup error:', error);
    process.exit(1);
});

process.on('SIGINT', () => {
    server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
});
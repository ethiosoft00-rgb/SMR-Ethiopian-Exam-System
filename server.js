// ============================================================
// SMR - Student Mark Recognition
// Express server + image upload + Supabase Storage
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
// STATIC WEBSITE
// ============================================================

const blockedNames = new Set([
    'server.js',
    'package.json',
    'package-lock.json',
    '.env',
    '.gitignore'
]);

app.use((req, res, next) => {
    const requestedName = path.basename(
        decodeURIComponent(req.path)
    ).toLowerCase();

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
    console.log(' Upload: POST /api/scans');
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
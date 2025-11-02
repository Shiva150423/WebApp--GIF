// server.js
// Accept uploads and enqueue GIF jobs. Provide job status endpoint and serve generated GIFs.

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const morgan = require('morgan');
const { gifQueue } = require('./queue');

const app = express();
const PORT = process.env.PORT || 3000;

// temp upload root
const UPLOAD_ROOT = path.join(os.tmpdir(), 'gif-jobs-uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

// output dir served by express
const OUT_DIR = path.join(__dirname, 'tmp');
fs.mkdirSync(OUT_DIR, { recursive: true });

app.use(morgan('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// serve public frontend + tmp results
app.use(express.static(path.join(__dirname, 'public')));
app.use('/tmp', express.static(OUT_DIR, { index: false }));

// multer storage: each request gets a folder keyed by uuid
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const id = uuidv4();
    req.uploadId = id;
    const dir = path.join(UPLOAD_ROOT, id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    // sanitize & preserve extension
    const clean = file.originalname.replace(/\s+/g, '_').replace(/[^A-Za-z0-9_.-]/g, '');
    cb(null, clean);
  }
});
const upload = multer({ storage, limits: { fileSize: 150 * 1024 * 1024, files: 200 } });

// POST /api/gif -> enqueue job, respond with jobId
app.post('/api/gif', upload.any(), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files provided. Upload images[] or a video file.' });
    }

    const params = {
      fps: Math.max(1, parseInt(req.body.fps || '10', 10)),
      width: req.body.width ? parseInt(req.body.width, 10) : null,
      height: req.body.height ? parseInt(req.body.height, 10) : null,
      loop: typeof req.body.loop !== 'undefined' ? parseInt(req.body.loop || '0', 10) : 0,
      colors: Math.min(256, Math.max(2, parseInt(req.body.colors || '256', 10)))
    };

    const jobPayload = {
      uploadId: req.uploadId,
      files: req.files.map(f => ({ path: f.path, mimetype: f.mimetype, originalname: f.originalname })),
      params
    };

    const job = await gifQueue.add('create-gif', jobPayload, { removeOnComplete: false, removeOnFail: false });

    // Return jobId immediately
    res.json({ jobId: job.id, status: 'queued' });
  } catch (err) {
    console.error('Enqueue error', err);
    res.status(500).json({ error: 'Failed to enqueue job' });
  }
});

// GET /api/job/:id -> return job state and result metadata (if completed)
app.get('/api/job/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const job = await gifQueue.getJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const state = await job.getState();
    const progress = job.progress || 0;
    const returnvalue = job.returnvalue || null;

    res.json({
      id: job.id,
      name: job.name,
      state,
      progress,
      result: returnvalue
    });
  } catch (err) {
    console.error('Job check error', err);
    res.status(500).json({ error: 'Failed to fetch job status' });
  }
});

// health
app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`API server listening at http://localhost:${PORT}`);
  console.log(`Serving outputs from /tmp -> ${OUT_DIR}`);
});

// worker.js
// BullMQ worker that processes GIF jobs: uses FFmpeg to create GIF and then calls Hugging Face
// to generate a short description and tags (using open/free models).
//
// Requirements:
// - FFmpeg installed on host and available in PATH
// - HF_API_TOKEN env var (free token from Hugging Face). If not provided, worker will skip AI step.
// - Redis available (queue.js uses REDIS_HOST / REDIS_PORT)
//

const { Worker } = require('bullmq');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ffmpeg = require('fluent-ffmpeg');
const rimraf = require('rimraf');
const { connection } = require('./queue');
const { v4: uuidv4 } = require('uuid');

const OUT_DIR = path.join(__dirname, 'tmp');
fs.mkdirSync(OUT_DIR, { recursive: true });

function cleanupDir(dir) {
  return new Promise(res => rimraf(dir, () => res()));
}

// call Hugging Face Inference API (text generation) using global fetch (Node 18+)
async function callHF(prompt) {
  const hfToken = process.env.HF_API_TOKEN;
  if (!hfToken) {
    console.warn('HF_API_TOKEN not set; skipping AI metadata step.');
    return null;
  }

  // Choose a lightweight open model. Examples: "gpt2", "distilgpt2", or small instruction models.
  // gpt2 is simpler and free, but tends to be less instruction-following. For simple tag generation it works.
  // You can change modelId to any open model on HF.
  const modelId = process.env.HF_MODEL_ID || 'distilgpt2';

  const url = `https://api-inference.huggingface.co/models/${modelId}`;

  const body = {
    inputs: prompt,
    // optional parameters for generation
    parameters: { max_new_tokens: 120, temperature: 0.7, top_p: 0.9 },
    options: { wait_for_model: true }
  };

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: undefined
    });

    if (!resp.ok) {
      const text = await resp.text();
      console.error('HF inference failed:', resp.status, text);
      return null;
    }

    const data = await resp.json();
    // For many HF text-gen models, the response is an array with { generated_text }
    if (Array.isArray(data) && data[0] && data[0].generated_text) {
      return data[0].generated_text;
    }
    // Some models return different formats (e.g., text directly)
    if (typeof data === 'string') return data;
    if (data && data.generated_text) return data.generated_text;
    return JSON.stringify(data).slice(0, 1000);
  } catch (err) {
    console.error('HF call error', err);
    return null;
  }
}

async function processJob(job) {
  const { uploadId, files, params } = job.data;
  const uploadDir = path.join(os.tmpdir(), 'gif-jobs-uploads', uploadId);
  const jobOutDir = path.join(OUT_DIR, job.id.toString());
  fs.mkdirSync(jobOutDir, { recursive: true });

  const palettePath = path.join(jobOutDir, 'palette.png');
  const resultGif = path.join(jobOutDir, 'result.gif');

  const fps = params?.fps || 10;
  const width = params?.width || null;
  const height = params?.height || null;
  const loop = typeof params?.loop !== 'undefined' ? params.loop : 0;
  const colors = Math.min(256, Math.max(2, params?.colors || 256));

  job.updateProgress(5);

  try {
    // detect video or images
    const videoFile = files.find(f => f.mimetype && f.mimetype.startsWith('video/'));
    const imageFiles = files.filter(f => f.mimetype && f.mimetype.startsWith('image/'));

    const filterParts = [`fps=${fps}`];
    if (width || height) filterParts.push(`scale=${width || -1}:${height || -1}:flags=lanczos`);
    const filterStr = filterParts.join(',');

    if (videoFile && imageFiles.length === 0) {
      // Use video input
      await new Promise((resolve, reject) => {
        ffmpeg(videoFile.path)
          .complexFilter([filterStr, `palettegen=max_colors=${colors}`])
          .outputOptions('-y')
          .save(palettePath)
          .on('end', resolve)
          .on('error', reject);
      });

      job.updateProgress(30);

      await new Promise((resolve, reject) => {
        ffmpeg(videoFile.path)
          .input(palettePath)
          .complexFilter([filterStr, 'paletteuse=dither=bayer:bayer_scale=5'])
          .outputOptions('-y', '-loop', String(loop))
          .save(resultGif)
          .on('end', resolve)
          .on('error', reject);
      });
    } else if (imageFiles.length > 0) {
      // Copy images into a frames folder and use frame%04d
      const framesDir = path.join(jobOutDir, 'frames');
      fs.mkdirSync(framesDir, { recursive: true });
      // ensure the images are ordered by upload order (files array order)
      for (let i = 0; i < imageFiles.length; i++) {
        const src = imageFiles[i].path;
        const ext = path.extname(src) || '.png';
        const target = path.join(framesDir, `frame${String(i + 1).padStart(4, '0')}${ext}`);
        fs.copyFileSync(src, target);
      }
      const ext = path.extname(fs.readdirSync(framesDir)[0]);
      const pattern = path.join(framesDir, `frame%04d${ext}`);

      // palette
      await new Promise((resolve, reject) => {
        ffmpeg()
          .input(pattern)
          .inputOptions('-start_number 1')
          .complexFilter([filterStr, `palettegen=max_colors=${colors}`])
          .outputOptions('-y')
          .save(palettePath)
          .on('end', resolve)
          .on('error', reject);
      });

      job.updateProgress(40);

      // gif
      await new Promise((resolve, reject) => {
        ffmpeg()
          .input(pattern)
          .inputOptions('-start_number 1')
          .input(palettePath)
          .complexFilter([filterStr, 'paletteuse=dither=bayer:bayer_scale=5'])
          .outputOptions('-y', '-loop', String(loop))
          .save(resultGif)
          .on('end', resolve)
          .on('error', reject);
      });
    } else {
      throw new Error('No valid video or images found in job files');
    }

    job.updateProgress(80);

    // After successful GIF creation, call HF model to produce description & tags
    // We'll craft a prompt that asks for a short description and comma-separated tags.
    const listOfFrames = (files || []).map(f => f.originalname || path.basename(f.path)).slice(0, 20).join(', ');
    const prompt = `You are an assistant that describes images/animations. Provide:
1) A single concise sentence (max 25 words) describing the GIF created from frames: ${listOfFrames}.
2) A short list of 6 tags (comma-separated) relevant to the GIF.

Return only the description on the first line and the tags on the second line.`;

    const hfResp = await callHF(prompt);

    let description = null;
    let tags = [];

    if (hfResp) {
      // Parse into two lines
      const lines = hfResp.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length >= 2) {
        description = lines[0];
        tags = lines[1].split(/,|\|/).map(t => t.trim()).filter(Boolean).slice(0, 10);
      } else if (lines.length === 1) {
        // attempt to extract tags from the single line or fallback
        description = lines[0].slice(0, 200);
      } else {
        description = hfResp.slice(0, 200);
      }
    } else {
      description = 'No AI metadata (HF token not set or inference failed).';
    }

    job.updateProgress(95);

    // Return result metadata. Serve GIF at /tmp/<job.id>/result.gif
    const publicGifPath = `/tmp/${job.id}/result.gif`;
    // ensure file is present
    if (!fs.existsSync(resultGif)) {
      throw new Error('Result GIF not found after creation');
    }
    // copy result into OUT_DIR/<job.id>/result.gif (we already saved into jobOutDir inside OUT_DIR)
    // respond with metadata
    return { success: true, gifPath: publicGifPath, description, tags, sizeBytes: fs.statSync(resultGif).size };
  } catch (err) {
    console.error('Job processing failed', err);
    throw err;
  } finally {
    // Note: we intentionally do NOT delete jobOutDir because we serve it from /tmp/<jobId>.
    // Optionally, implement TTL or background cleanup for tmp files.
  }
}

// Instantiate Worker
const worker = new Worker('gifJobs', async (job) => {
  // call processJob
  return await processJob(job);
}, { connection });

worker.on('completed', (job) => {
  console.log(`Job ${job.id} completed`);
});

worker.on('failed', (job, err) => {
  console.error(`Job ${job.id} failed: ${err?.message || err}`);
});

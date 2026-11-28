import 'dotenv/config';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import mongoose from 'mongoose';
import { spawn } from 'node:child_process';
import OpenAI from 'openai';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env, hasAI } from './config/env.js';
import { Project } from './models/Project.js';
import { downloadObjectToFile, uploadFile } from './services/storage.js';
import { createVisualEditPlan } from './services/aiDirector.js';

if (!env.REDIS_URL || !env.MONGODB_URI) throw new Error('REDIS_URL and MONGODB_URI are required to run the video worker.');
await mongoose.connect(env.MONGODB_URI);
const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const dimensions = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080], '4:5': [1080, 1350] };

function run(command, args, { timeoutMs = 15 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let settled = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error(`${command} timed out.`)); }, timeoutMs);
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve({ stdout, stderr }); };
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-12000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-12000); });
    child.on('error', finish);
    child.on('close', code => code === 0 ? finish() : finish(new Error(`${command} exited with ${code}: ${stderr}`)));
  });
}

async function probe(file) {
  const result = await run(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { timeoutMs: 60_000 });
  return JSON.parse(result.stdout);
}

async function sampleFrames(file, duration, work, sourceIndex, isImage = false) {
  const samples = isImage ? [0] : [...new Set([Math.min(duration * 0.15, Math.max(0, duration - 0.2)), duration * 0.5, Math.max(0, duration * 0.85)])];
  const frames = [];
  for (let index = 0; index < samples.length; index++) {
    const timestampSeconds = Math.max(0, Math.min(duration - 0.05, samples[index]));
    const framePath = join(work, `frame-${sourceIndex}-${index}.jpg`);
    const args = ['-y'];
    if (!isImage) args.push('-ss', String(timestampSeconds));
    args.push('-i', file, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '5', framePath);
    await run(ffmpeg, args, { timeoutMs: 45_000 });
    const bytes = await readFile(framePath);
    if (bytes.length && bytes.length < 2 * 1024 * 1024) frames.push({ timestampSeconds, base64: bytes.toString('base64') });
    await rm(framePath, { force: true });
  }
  return frames;
}


async function createCaptions(videoPath, work) {
  if (!hasAI) return null;
  const audioPath = join(work, 'caption-audio.mp3');
  const srtPath = join(work, 'captions.srt');
  const timestamp = seconds => {
    const ms = Math.max(0, Math.round(Number(seconds || 0) * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
    return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(r).padStart(3,'0')}`;
  };
  try {
    await run(ffmpeg, ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', audioPath], { timeoutMs: 300000 });
    const audioStats = await stat(audioPath);
    if (!audioStats.size || audioStats.size > 24 * 1024 * 1024) return null;
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: 120000, maxRetries: 1 });
    const transcript = await client.audio.transcriptions.create({ file: createReadStream(audioPath), model: 'whisper-1', response_format: 'verbose_json', timestamp_granularities: ['segment'] });
    const segments = (transcript.segments || []).filter(item => String(item.text || '').trim() && Number(item.end) > Number(item.start));
    if (!segments.length) return null;
    const srt = segments.map((item, index) => `${index + 1}\n${timestamp(item.start)} --> ${timestamp(item.end)}\n${String(item.text).trim()}\n`).join('\n');
    await writeFile(srtPath, srt, 'utf8');
    return srtPath;
  } catch (error) {
    console.warn('[worker] automatic captions unavailable:', error.message);
    return null;
  }
}

async function renderProject(project, job) {
  const videos = project.assets.filter(asset => asset.status === 'uploaded' && (asset.mimeType.startsWith('video/') || asset.mimeType.startsWith('image/')));
  const musicAsset = project.assets.find(asset => asset.status === 'uploaded' && asset.mimeType.startsWith('audio/'));
  if (!videos.length) throw Object.assign(new Error('Upload at least one verified video or image. Audio files can be added as a music bed.'), { code: 'NO_VISUAL_ASSETS' });
  const work = await mkdtemp(join(tmpdir(), 'vdyo-'));
  try {
    const size = dimensions[project.aspectRatio] || dimensions['9:16'];
    const width = size[0]; const height = size[1];
    const target = Math.max(5, Number(project.targetDurationSeconds) || 30);
    const clips = [];

    // Download, probe and sample footage before asking the visual editor to select moments.
    for (let index = 0; index < videos.length; index++) {
      const asset = videos[index];
      const source = join(work, `source-${index}.media`);
      await downloadObjectToFile(asset.key, source);
      const metadata = await probe(source);
      const video = (metadata.streams || []).find(stream => stream.codec_type === 'video');
      if (!video) throw Object.assign(new Error(`No video stream found in ${asset.originalName}.`), { code: 'INVALID_VIDEO_STREAM' });
      const durationSeconds = Number(metadata.format?.duration || video.duration || 0);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 4 * 60 * 60) throw Object.assign(new Error(`Invalid or unsupported duration for ${asset.originalName}.`), { code: 'INVALID_MEDIA_DURATION' });
      const frames = await sampleFrames(source, durationSeconds, work, index);
      clips.push({ sourceIndex: index, originalName: asset.originalName, key: asset.key, path: source, durationSeconds, hasAudio: (metadata.streams || []).some(stream => stream.codec_type === 'audio'), frames });
      await job.updateProgress(Math.round(5 + ((index + 1) / videos.length) * 20));
    }

    await Project.updateOne({ _id: project._id }, { status: 'editing', progress: 28 });
    let visualPlan;
    try {
      visualPlan = await createVisualEditPlan(project, clips);
    } catch (error) {
      console.warn('[worker] visual analysis unavailable; using safe fallback:', error.message);
      visualPlan = { mode: 'fallback', narrativeArc: 'Visual analysis failed; clips were arranged sequentially.', shots: clips.map((clip, index) => ({ sourceIndex: index, startSeconds: 0, endSeconds: Math.min(clip.durationSeconds, target / clips.length), purpose: index === 0 ? 'Opening' : 'Story', editingNotes: 'Sequential fallback segment.' })) };
    }
    project.visualPlan = visualPlan;
    await project.save();

    const selectedShots = [];
    let remaining = target;
    for (const shot of visualPlan.shots || []) {
      const clip = clips.find(item => item.sourceIndex === shot.sourceIndex);
      if (!clip || remaining < 0.5) continue;
      const start = clip.isImage ? 0 : Math.max(0, Math.min(clip.durationSeconds - 0.1, Number(shot.startSeconds) || 0));
      const end = Math.min(clip.durationSeconds, Number(shot.endSeconds) || clip.durationSeconds);
      const duration = Math.min(end - start, remaining);
      if (duration < 0.5) continue;
      selectedShots.push({ ...shot, source: clip, startSeconds: start, durationSeconds: duration });
      remaining -= duration;
    }
    if (!selectedShots.length) throw Object.assign(new Error('The edit plan did not contain any usable footage.'), { code: 'EMPTY_EDIT_PLAN' });

    const normalized = [];
    for (let index = 0; index < selectedShots.length; index++) {
      const shot = selectedShots[index];
      const output = join(work, `segment-${index}.mp4`);
      const args = ['-y'];
      if (shot.source.isImage) args.push('-loop', '1', '-t', String(shot.durationSeconds), '-i', shot.source.path);
      else args.push('-ss', String(shot.startSeconds), '-i', shot.source.path);
      if (!shot.source.hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      args.push('-t', String(shot.durationSeconds), '-map', '0:v:0');
      args.push(...(shot.source.hasAudio ? ['-map', '0:a:0?'] : ['-map', '1:a:0']));
      args.push('-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=30`);
      args.push('-c:v', 'libx264', '-preset', process.env.FFMPEG_PRESET || 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', '-af', 'aresample=async=1:first_pts=0', '-movflags', '+faststart', output);
      await run(ffmpeg, args);
      normalized.push(output);
      const progress = Math.round(30 + ((index + 1) / selectedShots.length) * 48);
      await job.updateProgress(progress);
      await Project.updateOne({ _id: project._id }, { status: 'rendering', progress });
    }

    const concatList = join(work, 'concat.txt');
    await writeFile(concatList, normalized.map(file => `file '${file.replaceAll("'", "'\\''")}'`).join('\n'));
    const rendered = join(work, 'render.mp4');
    await run(ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', '-movflags', '+faststart', rendered]);
    await Project.updateOne({ _id: project._id }, { status: 'quality_check', progress: 84 });

    const captionsPath = await createCaptions(rendered, work);
    if (captionsPath) {
      const captioned = join(work, 'captioned.mp4');
      try {
        await run(ffmpeg, ['-y', '-i', rendered, '-vf', `subtitles=${captionsPath}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'copy', '-movflags', '+faststart', captioned]);
        rendered = captioned;
      } catch (error) {
        console.warn('[worker] subtitle burn-in unavailable; SRT sidecar will be kept:', error.message);
      }
    }
    const qc = await probe(rendered);
    const qcVideo = (qc.streams || []).find(stream => stream.codec_type === 'video');
    const outputDuration = Number(qc.format?.duration || 0);
    if (!qcVideo || outputDuration <= 0 || !Number(qcVideo.width) || !Number(qcVideo.height) || outputDuration > target + 2) {
      throw Object.assign(new Error('Rendered output did not pass media integrity checks.'), { code: 'OUTPUT_QC_FAILED' });
    }
    const outputKey = `projects/${project._id}/exports/${Date.now()}-vdyo-final.mp4`;
    const uploaded = await uploadFile(outputKey, rendered);
    let captionsKey;
    if (captionsPath) {
      captionsKey = `projects/${project._id}/exports/${Date.now()}-captions.srt`;
      await uploadFile(captionsKey, captionsPath, 'application/x-subrip');
    }
    return { key: outputKey, captionsKey, size: uploaded.size, durationSeconds: outputDuration, width: Number(qcVideo.width), height: Number(qcVideo.height) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const worker = new Worker('vdyo-video-jobs', async job => {
  const project = await Project.findById(job.data.projectId);
  if (!project) throw new Error('Project no longer exists.');
  try {
    project.status = 'analysing'; project.progress = 5; project.error = undefined; await project.save();
    const output = await renderProject(project, job);
    if (project.output?.key) project.revisionHistory.push({ revisionNumber: project.revisionCount, feedback: project.revisionFeedback || '', output: project.output, visualPlan: project.visualPlan, createdAt: new Date() });
    project.revisionCount += 1; project.revisionFeedback = '';
    project.status = 'ready'; project.progress = 100; project.output = output;
    project.completedAt = new Date(); project.error = undefined;
    await project.save();
    return { projectId: project.id, outputKey: output.key };
  } catch (error) {
    project.status = 'failed';
    project.error = { code: error.code || 'RENDER_FAILED', message: error.message };
    await project.save();
    throw error;
  }
}, { connection, concurrency: Math.max(1, Math.min(2, Number(process.env.VIDEO_WORKER_CONCURRENCY || 1))), lockDuration: 30 * 60 * 1000 });

worker.on('completed', job => console.log('[worker] completed', job.id));
worker.on('failed', (job, error) => console.error('[worker] failed', job?.id, error.message));
console.log('[worker] VDYO visual-analysis render worker is listening');

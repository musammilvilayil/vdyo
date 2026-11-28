import 'dotenv/config';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import mongoose from 'mongoose';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from './config/env.js';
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

async function sampleFrames(file, duration, work, sourceIndex) {
  const samples = [...new Set([Math.min(duration * 0.15, Math.max(0, duration - 0.2)), duration * 0.5, Math.max(0, duration * 0.85)])];
  const frames = [];
  for (let index = 0; index < samples.length; index++) {
    const timestampSeconds = Math.max(0, Math.min(duration - 0.05, samples[index]));
    const framePath = join(work, `frame-${sourceIndex}-${index}.jpg`);
    await run(ffmpeg, ['-y', '-ss', String(timestampSeconds), '-i', file, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '5', framePath], { timeoutMs: 45_000 });
    const bytes = await readFile(framePath);
    if (bytes.length && bytes.length < 2 * 1024 * 1024) frames.push({ timestampSeconds, base64: bytes.toString('base64') });
    await rm(framePath, { force: true });
  }
  return frames;
}

async function renderProject(project, job) {
  const videos = project.assets.filter(asset => asset.status === 'uploaded' && asset.mimeType.startsWith('video/'));
  if (!videos.length) throw Object.assign(new Error('Upload at least one verified video clip.'), { code: 'NO_VIDEO_ASSETS' });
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
      const start = Math.max(0, Math.min(clip.durationSeconds - 0.1, Number(shot.startSeconds) || 0));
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
      const args = ['-y', '-ss', String(shot.startSeconds), '-i', shot.source.path];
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

    const qc = await probe(rendered);
    const qcVideo = (qc.streams || []).find(stream => stream.codec_type === 'video');
    const outputDuration = Number(qc.format?.duration || 0);
    if (!qcVideo || outputDuration <= 0 || !Number(qcVideo.width) || !Number(qcVideo.height) || outputDuration > target + 2) {
      throw Object.assign(new Error('Rendered output did not pass media integrity checks.'), { code: 'OUTPUT_QC_FAILED' });
    }
    const outputKey = `projects/${project._id}/exports/${Date.now()}-vdyo-final.mp4`;
    const uploaded = await uploadFile(outputKey, rendered);
    return { key: outputKey, size: uploaded.size, durationSeconds: outputDuration, width: Number(qcVideo.width), height: Number(qcVideo.height) };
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

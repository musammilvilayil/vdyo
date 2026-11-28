import { Router } from 'express';
import { z } from 'zod';
import { Project } from '../models/Project.js';
import { createUploadUrl, verifyUploadedObject, createDownloadUrl, deleteObject } from '../services/storage.js';
import { getVideoQueue } from '../queue.js';
import { createEditingBrief } from '../services/aiDirector.js';
import { projectFilter, isAssetKeyForProject } from '../security/projectAccess.js';
import { env } from '../config/env.js';

const router = Router();
const ownedBy = userId => ({ 'customer.userId': userId });
const createSchema = z.object({
  customer: z.object({ name: z.string().trim().min(1).max(100), email: z.string().email().optional() }),
  title: z.string().trim().min(2).max(140),
  format: z.enum(['reel','short','youtube','wedding','promo','custom']).default('reel'),
  aspectRatio: z.enum(['9:16','16:9','1:1','4:5']).default('9:16'),
  targetDurationSeconds: z.number().int().min(5).max(3600).default(30),
  style: z.string().max(1000).default('Dynamic, clean, platform-native'),
  instructions: z.string().max(5000).default('')
});
const uploadSchema = z.object({
  fileName: z.string().min(1).max(240),
  mimeType: z.string().min(1).max(120),
  size: z.number().int().positive()
});
const allowedTypes = new Set(process.env.ALLOWED_UPLOAD_TYPES?.split(',') ?? ['video/mp4','video/quicktime','video/webm','image/jpeg','image/png','audio/mpeg','audio/mp4']);

router.post('/', async (req, res) => {
  const input = createSchema.parse(req.body);
  const activeProjects = await Project.countDocuments({ 'customer.userId': req.userId, status: { $in: ['draft','awaiting_uploads','queued','analysing','editing','rendering','quality_check'] } });
  if (activeProjects >= env.MAX_ACTIVE_PROJECTS_PER_USER) return res.status(429).json({ error: { code: 'PROJECT_LIMIT_REACHED', message: 'Your account has reached its active project limit.' } });
  const project = await Project.create({ ...input, customer: { ...input.customer, userId: req.userId }, projectCode: `VD-${String(Date.now()).slice(-7)}`, status: 'awaiting_uploads' });
  res.status(201).json({ project });
});

router.get('/', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const filter = { ...ownedBy(req.userId), ...(req.query.status ? { status: req.query.status } : {}) };
  const [projects, total] = await Promise.all([
    Project.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Project.countDocuments(filter)
  ]);
  res.json({ projects, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

router.get('/:id', async (req, res) => {
  const project = await Project.findOne(projectFilter(req.params.id, req.userId)).lean();
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  const assets = await Promise.all((project.assets || []).map(async asset => ({
    ...asset, downloadUrl: asset.status === 'uploaded' ? await createDownloadUrl(asset.key).catch(() => null) : null
  })));
  const signOutput = async output => output?.key ? {
    ...output,
    downloadUrl: await createDownloadUrl(output.key).catch(() => null),
    captionsUrl: output.captionsKey ? await createDownloadUrl(output.captionsKey).catch(() => null) : null
  } : output;
  const output = await signOutput(project.output);
  const revisionHistory = await Promise.all((project.revisionHistory || []).map(async revision => ({ ...revision, output: await signOutput(revision.output) })));
  res.json({ project: { ...project, assets, output, revisionHistory } });
});

router.post('/:id/uploads', async (req, res) => {
  const input = uploadSchema.parse(req.body);
  if (!allowedTypes.has(input.mimeType)) return res.status(415).json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'This file type is not allowed.' } });
  const maxBytes = Number(process.env.MAX_UPLOAD_BYTES || 5 * 1024 * 1024 * 1024);
  if (input.size > maxBytes) return res.status(413).json({ error: { code: 'FILE_TOO_LARGE', message: 'File exceeds the configured upload limit.' } });
  const project = await Project.findOne(projectFilter(req.params.id, req.userId));
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  if (project.assets.length >= 50) return res.status(429).json({ error: { code: 'PROJECT_ASSET_LIMIT', message: 'A project can contain at most 50 uploaded assets.' } });
  const usage = await Project.aggregate([
    { $match: { 'customer.userId': req.userId } },
    { $unwind: '$assets' },
    { $group: { _id: null, bytes: { $sum: '$assets.size' } } }
  ]);
  const usedBytes = usage[0]?.bytes || 0;
  if (usedBytes + input.size > env.MAX_USER_STORAGE_BYTES) return res.status(413).json({ error: { code: 'STORAGE_QUOTA_EXCEEDED', message: 'This upload would exceed your account storage allowance.' } });
  const signed = await createUploadUrl({ projectId: project.id, ...input });
  project.assets.push({ key: signed.key, originalName: input.fileName, mimeType: input.mimeType, size: input.size, role: input.mimeType.startsWith('audio/') ? 'music' : 'source', status: 'pending' });
  await project.save();
  res.status(201).json(signed);
});

router.post('/:id/uploads/complete', async (req, res) => {
  const schema = z.object({ key: z.string().min(1) });
  const { key } = schema.parse(req.body);
  const project = await Project.findOne(projectFilter(req.params.id, req.userId));
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  if (!isAssetKeyForProject(key, project.id)) return res.status(403).json({ error: { code: 'INVALID_ASSET_KEY', message: 'Asset key does not belong to this project.' } });
  const asset = project.assets.find(item => item.key === key);
  if (!asset) return res.status(404).json({ error: { code: 'ASSET_NOT_FOUND', message: 'Upload was not registered for this project.' } });
  await verifyUploadedObject(key, asset.size, asset.mimeType);
  asset.status = 'uploaded';
  await project.save();
  res.json({ ok: true, assetId: asset.id });
});


router.patch('/:id', async (req, res) => {
  const schema = z.object({
    title: z.string().trim().min(2).max(140).optional(),
    style: z.string().max(1000).optional(),
    instructions: z.string().max(5000).optional(),
    targetDurationSeconds: z.number().int().min(5).max(3600).optional(),
    aspectRatio: z.enum(['9:16','16:9','1:1','4:5']).optional()
  }).refine(value => Object.keys(value).length > 0, { message: 'Provide at least one project field to update.' });
  const input = schema.parse(req.body);
  const project = await Project.findOneAndUpdate(projectFilter(req.params.id, req.userId), { $set: input }, { new: true, runValidators: true });
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  res.json({ project });
});

router.post('/:id/revisions', async (req, res) => {
  const schema = z.object({ feedback: z.string().trim().min(3).max(2000) });
  const { feedback } = schema.parse(req.body);
  const project = await Project.findOne(projectFilter(req.params.id, req.userId));
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  if (!project.output?.key) return res.status(409).json({ error: { code: 'REVISION_REQUIRES_EXPORT', message: 'Generate the first export before requesting a revision.' } });
  if (['queued','analysing','editing','rendering','quality_check'].includes(project.status)) return res.status(409).json({ error: { code: 'PROJECT_ALREADY_PROCESSING', message: 'This project is already being processed.' } });
  const queue = getVideoQueue();
  project.revisionFeedback = feedback;
  project.status = 'queued';
  project.progress = 5;
  project.error = undefined;
  await project.save();
  const job = await queue.add('process-project', { projectId: project.id }, { jobId: `${project.id}-revision-${Date.now()}` });
  res.status(202).json({ project, jobId: job.id });
});

router.delete('/:id', async (req, res) => {
  const project = await Project.findOne(projectFilter(req.params.id, req.userId));
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  const revisionKeys = (project.revisionHistory || []).flatMap(revision => [revision.output?.key, revision.output?.captionsKey]);
  const keys = [...(project.assets || []).map(asset => asset.key), project.output?.key, project.output?.captionsKey, ...revisionKeys].filter(Boolean);
  for (const key of keys) await deleteObject(key);
  await project.deleteOne();
  res.sendStatus(204);
});

router.post('/:id/process', async (req, res) => {
  const project = await Project.findOne(projectFilter(req.params.id, req.userId));
  if (!project) return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } });
  if (!project.assets.some(asset => asset.status === 'uploaded' && (asset.mimeType.startsWith('video/') || asset.mimeType.startsWith('image/')))) return res.status(409).json({ error: { code: 'NO_VISUAL_ASSETS', message: 'Upload at least one verified video or image. Audio uploads are added as a music bed.' } });
  if (['queued','analysing','editing','rendering','quality_check'].includes(project.status)) return res.status(409).json({ error: { code: 'PROJECT_ALREADY_PROCESSING', message: 'This project is already being processed.' } });
  const queue = getVideoQueue();
  const brief = await createEditingBrief({ ...project.toObject(), revisionFeedback: project.revisionFeedback || '' }, project.assets.filter(asset => asset.status === 'uploaded'));
  project.aiBrief = brief;
  project.status = 'queued';
  project.progress = 5;
  project.error = undefined;
  await project.save();
  const job = await queue.add('process-project', { projectId: project.id }, { jobId: `${project.id}-${Date.now()}` });
  res.status(202).json({ project, jobId: job.id });
});

export default router;

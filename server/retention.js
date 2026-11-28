import 'dotenv/config';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { connectDatabase } from './db.js';
import { Project } from './models/Project.js';
import { deleteObject } from './services/storage.js';

const connected = await connectDatabase();
if (!connected) throw new Error('MONGODB_URI is required for the retention task.');
const cutoff = new Date(Date.now() - env.RETENTION_DAYS * 24 * 60 * 60 * 1000);
let removed = 0;
try {
  while (true) {
    const projects = await Project.find({
      updatedAt: { $lt: cutoff },
      status: { $in: ['ready', 'failed', 'cancelled'] }
    }).sort({ updatedAt: 1 }).limit(50);
    if (!projects.length) break;
    for (const project of projects) {
      const revisionKeys = (project.revisionHistory || []).flatMap(revision => [revision.output?.key, revision.output?.captionsKey]);
      const keys = [...(project.assets || []).map(asset => asset.key), project.output?.key, project.output?.captionsKey, ...revisionKeys].filter(Boolean);
      try {
        for (const key of [...new Set(keys)]) await deleteObject(key);
        await project.deleteOne();
        removed += 1;
      } catch (error) {
        console.error('[retention] could not remove project', project.id, error.message);
      }
    }
  }
  console.log(`[retention] removed ${removed} projects older than ${env.RETENTION_DAYS} days`);
} finally {
  await mongoose.disconnect();
}

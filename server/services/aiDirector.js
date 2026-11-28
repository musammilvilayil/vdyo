import OpenAI from 'openai';
import { env, hasAI } from '../config/env.js';
import { buildFallbackVisualPlan, validateVisualPlan } from './editPlan.js';
export { buildFallbackVisualPlan, validateVisualPlan } from './editPlan.js';

const briefSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    creativeDirection: { type: 'string' }, hook: { type: 'string' },
    targetDurationSeconds: { type: 'integer' }, aspectRatio: { type: 'string', enum: ['9:16','16:9','1:1','4:5'] },
    musicMood: { type: 'string' }, captionStyle: { type: 'string' },
    sequence: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { purpose: { type: 'string' }, suggestedDurationSeconds: { type: 'integer' }, editingNotes: { type: 'string' } },
      required: ['purpose','suggestedDurationSeconds','editingNotes'] } },
    qualityChecks: { type: 'array', items: { type: 'string' } }
  },
  required: ['creativeDirection','hook','targetDurationSeconds','aspectRatio','musicMood','captionStyle','sequence','qualityChecks']
};

const visualPlanSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    narrativeArc: { type: 'string' },
    shots: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: {
        sourceIndex: { type: 'integer' }, startSeconds: { type: 'number' }, endSeconds: { type: 'number' },
        purpose: { type: 'string' }, editingNotes: { type: 'string' }
      }, required: ['sourceIndex','startSeconds','endSeconds','purpose','editingNotes']
    } }
  }, required: ['narrativeArc','shots']
};

export async function createVisualEditPlan(project, clips) {
  if (!hasAI || !clips.some(clip => clip.frames?.length)) {
    return buildFallbackVisualPlan(project, clips);
  }
  const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: 90_000, maxRetries: 2 });
  const content = [{ type: 'text', text: JSON.stringify({
    task: 'Create an engaging edit using the sampled frames. Each frame is labelled with its source clip index and timestamp. Choose actual time ranges around the supplied timestamps; do not invent events outside what the frames support.',
    project: { title: project.title, format: project.format, targetDurationSeconds: project.targetDurationSeconds, aspectRatio: project.aspectRatio, style: project.style, instructions: project.instructions, revisionFeedback: project.revisionFeedback || '' },
    clips: clips.map(clip => ({ sourceIndex: clip.sourceIndex, fileName: clip.originalName, durationSeconds: clip.durationSeconds, frames: clip.frames.map(frame => ({ timestampSeconds: frame.timestampSeconds })) }))
  }) }];
  for (const clip of clips) for (const frame of clip.frames || []) {
    content.push({ type: 'text', text: `Source clip ${clip.sourceIndex}, timestamp ${frame.timestampSeconds.toFixed(2)} seconds.` });
    content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame.base64}`, detail: 'low' } });
  }
  const response = await client.chat.completions.create({
    model: env.OPENAI_MODEL,
    temperature: 0.2,
    response_format: { type: 'json_schema', json_schema: { name: 'vdyo_visual_edit_plan', strict: true, schema: visualPlanSchema } },
    messages: [
      { role: 'system', content: 'You are VDYO\'s visual editor. Inspect the supplied video frame samples and produce a concise, coherent shot order. Prefer visually interesting, varied, relevant moments. Do not claim details that are not visible. Return valid source indexes and time ranges within each source clip. Respect the target duration.' },
      { role: 'user', content }
    ]
  });
  const parsed = JSON.parse(response.choices?.[0]?.message?.content || '{}');
  return validateVisualPlan({ ...parsed, mode: 'ai' }, clips, project.targetDurationSeconds);
}

export async function createEditingBrief(project, assets) {
  if (!hasAI) {
    return {
      mode: 'fallback', creativeDirection: project.style,
      hook: 'Open with the strongest visual moment.', targetDurationSeconds: project.targetDurationSeconds,
      aspectRatio: project.aspectRatio, musicMood: 'Use music you have permission to publish.',
      captionStyle: 'High-contrast, mobile-readable captions.',
      sequence: [
        { purpose: 'Hook', suggestedDurationSeconds: 3, editingNotes: 'Lead with a clear, visually strong opening.' },
        { purpose: 'Main story', suggestedDurationSeconds: Math.max(2, project.targetDurationSeconds - 6), editingNotes: 'Build a coherent visual sequence.' },
        { purpose: 'Closing', suggestedDurationSeconds: 3, editingNotes: 'Finish with a deliberate end frame.' }
      ],
      qualityChecks: ['Verify source media', 'Check aspect ratio and safe areas', 'Review audio levels'],
      note: 'AI provider is not configured; generated a starter brief.'
    };
  }
  try {
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: 60_000, maxRetries: 2 });
    const response = await client.chat.completions.create({
      model: env.OPENAI_MODEL, temperature: 0.4,
      response_format: { type: 'json_schema', json_schema: { name: 'vdyo_editing_brief', strict: true, schema: briefSchema } },
      messages: [
        { role: 'system', content: 'You are VDYO, a professional video editor and creative director. Produce a practical brief from the customer instructions and file metadata. Do not claim to have visually inspected media. Never recommend unlicensed copyrighted music.' },
        { role: 'user', content: JSON.stringify({ title: project.title, format: project.format, targetDurationSeconds: project.targetDurationSeconds, aspectRatio: project.aspectRatio, style: project.style, instructions: project.instructions, revisionFeedback: project.revisionFeedback || '', assets: assets.map(({ originalName, mimeType, size, durationSeconds }) => ({ originalName, mimeType, size, durationSeconds })) }) }
      ]
    });
    return { mode: 'ai', ...JSON.parse(response.choices?.[0]?.message?.content || '{}') };
  } catch (error) {
    console.warn('[ai-director] brief generation failed; using fallback:', error.message);
    return {
      mode: 'fallback', creativeDirection: project.style,
      hook: 'Open with the strongest visually relevant moment.', targetDurationSeconds: project.targetDurationSeconds,
      aspectRatio: project.aspectRatio, musicMood: 'Use music you have permission to publish.',
      captionStyle: 'High-contrast, mobile-readable captions.',
      sequence: [
        { purpose: 'Hook', suggestedDurationSeconds: 3, editingNotes: 'Lead with a visually strong opening.' },
        { purpose: 'Main story', suggestedDurationSeconds: Math.max(2, project.targetDurationSeconds - 6), editingNotes: 'Build a coherent sequence from selected footage.' },
        { purpose: 'Closing', suggestedDurationSeconds: 3, editingNotes: 'Finish with a deliberate end frame.' }
      ],
      qualityChecks: ['Verify source media', 'Check aspect ratio', 'Review audio levels'],
      note: 'AI brief generation was unavailable; the render worker will use visual analysis if available.'
    };
  }
}

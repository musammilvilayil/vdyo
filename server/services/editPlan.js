export function buildFallbackVisualPlan(project, clips) {
  const target = Math.max(5, Number(project.targetDurationSeconds) || 30);
  const usable = clips.filter(clip => Number.isFinite(clip.durationSeconds) && clip.durationSeconds > 0);
  if (!usable.length) throw Object.assign(new Error('No valid video clips were found.'), { code: 'NO_VALID_VIDEO' });
  const perClip = target / usable.length;
  const shots = usable.map((clip, index) => {
    const duration = Math.min(clip.durationSeconds, perClip);
    return {
      sourceIndex: clip.sourceIndex,
      startSeconds: 0,
      endSeconds: Math.max(0.5, duration),
      purpose: index === 0 ? 'Opening' : index === usable.length - 1 ? 'Closing' : 'Story',
      editingNotes: 'Fallback selection: use the opening portion of this source clip.'
    };
  });
  return { mode: 'fallback', narrativeArc: 'A simple sequential montage. Visual AI analysis was unavailable.', shots };
}

export function validateVisualPlan(plan, clips, targetDurationSeconds) {
  const byIndex = new Map(clips.map(clip => [clip.sourceIndex, clip]));
  const target = Math.max(5, Number(targetDurationSeconds) || 30);
  let remaining = target;
  const shots = [];
  for (const shot of Array.isArray(plan?.shots) ? plan.shots.slice(0, 16) : []) {
    const clip = byIndex.get(Number(shot.sourceIndex));
    if (!clip) continue;
    const start = Math.max(0, Number(shot.startSeconds));
    const end = Math.min(clip.durationSeconds, Number(shot.endSeconds));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 0.5 || remaining < 0.5) continue;
    const duration = Math.min(end - start, remaining);
    shots.push({
      sourceIndex: clip.sourceIndex,
      startSeconds: Number(start.toFixed(3)),
      endSeconds: Number((start + duration).toFixed(3)),
      purpose: String(shot.purpose || 'Story').slice(0, 120),
      editingNotes: String(shot.editingNotes || '').slice(0, 500)
    });
    remaining -= duration;
  }
  if (!shots.length) throw Object.assign(new Error('AI returned no usable video segments.'), { code: 'INVALID_AI_EDIT_PLAN' });
  return { mode: plan.mode || 'ai', narrativeArc: String(plan.narrativeArc || '').slice(0, 1000), shots };
}

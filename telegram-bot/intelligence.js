import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const exec = promisify(execFile);
export function mediaOf(message) {
  const file = message.animation || message.sticker || message.video || message.video_note || message.photo?.at(-1);
  if (!file) return;
  return { file, key: file.file_unique_id, animated: Boolean(message.animation || message.video || message.video_note || message.sticker?.is_video),
    unsupported: Boolean(message.sticker?.is_animated), type: message.photo ? 'Фото' : message.sticker ? 'Стикер' : 'GIF или видео' };
}

export function createIntelligence({ download, logger = console }) {
  const models = new Map();
  const recent = new Map();
  const results = new Map();
  async function model(task, name) {
    const cached = models.get(name);
    if (cached?.pipe) return cached.pipe;
    if (cached?.loading) throw new Error('model loading');
    if (cached?.retry > Date.now()) throw new Error('model unavailable');
    models.set(name, { loading: true });
    try {
      const { pipeline, env } = await import('@huggingface/transformers');
      if (process.env.TELEGRAM_STATE_FILE) env.cacheDir = join(process.env.TELEGRAM_STATE_FILE, '..', 'models');
      const pipe = await pipeline(task, name, { dtype: 'q8' });
      models.set(name, { pipe });
      logger.log('Модель модерации загружена: ' + task);
      return pipe;
    } catch {
      models.set(name, { retry: Date.now() + 300000 });
      logger.warn('Модель модерации недоступна: ' + task);
      throw new Error('model unavailable');
    }
  }
  const score = (output, labels) => Math.max(0, ...output.flat().filter(x => labels.test(x.label)).map(x => x.score));
  function remember(message, groupId) {
    const text = message.text ?? message.caption;
    if (!text?.trim()) return;
    const history = (recent.get(groupId) ?? []).filter(x => Date.now() - x.time < 180000);
    if (recent.size >= 32 && !recent.has(groupId)) recent.clear();
    recent.set(groupId, [...history.slice(-5), { text: text.slice(0, 250), time: Date.now() }]);
  }
  async function checkText(message, groupId, preview) {
    const text = message.text ?? message.caption;
    if (!text?.trim()) return;
    const history = (recent.get(groupId) ?? []).filter(x => Date.now() - x.time < 180000);
    const reply = message.reply_to_message?.text ?? message.reply_to_message?.caption;
    if (!preview) remember(message, groupId);
    const classifier = await model('text-classification', 'onnx-community/rubert-tiny-toxicity-ONNX');
    const labels = /^(toxic|insult|obscenity|threat|dangerous|identity_attack|severe_toxicity)$/i;
    const current = score(await classifier(text.slice(0, 1000), { top_k: null }), labels);
    if (current >= .55) return { review: true, reason: 'ИИ обнаружил возможную токсичность или оскорбление' };
    const context = [...history.map(x => x.text), reply].filter(Boolean).join('\n');
    if (context && (current >= .20 || reply || /(?:ты|вы).{0,30}(?:вообще|конечно|опять|гений|думать|умеешь)/iu.test(text))) {
      const contextual = await model('text-classification', 'onnx-community/distilbert-multilingual-toxicity-classifier-ONNX');
      const combined = score(await contextual(context.slice(-750) + '\n' + text.slice(0, 250), { top_k: null }), labels);
      if (combined >= .65) return { review: true, reason: 'Возможная агрессия в контексте разговора' };
    }
    if (/(?:ты|вы).{0,30}(?:думать умеешь|думать умеете|ну и гений|вообще думаешь)/iu.test(text)) {
      return { review: true, reason: 'Возможная пассивная агрессия' };
    }
  }
  async function checkMedia(media) {
    if (results.has(media.key)) return results.get(media.key);
    if (media.unsupported) return { review: true, media: true, reason: 'Анимированный стикер требует ручной проверки' };
    const bytes = await download(media.file);
    const directory = await mkdtemp(join(tmpdir(), 'rogatik-media-'));
    try {
      const input = join(directory, 'input');
      await writeFile(input, bytes);
      const { default: ffmpeg } = await import('@ffmpeg-installer/ffmpeg');
      const { RawImage } = await import('@huggingface/transformers');
      const classifier = await model('image-classification', 'onnx-community/nsfw_image_detection-ONNX');
      const times = media.animated ? [0, .25, .5, .75, .95].map(x => x * Math.min(media.file.duration || 4, 60)) : [0];
      let maximum = 0;
      let frames = 0;
      for (const time of times) {
        const output = join(directory, 'frame.jpg');
        await rm(output, { force: true });
        try {
          await exec(ffmpeg.path, ['-nostdin', '-v', 'error', '-ss', String(time), '-i', input, '-frames:v', '1', '-vf', 'scale=224:224:force_original_aspect_ratio=decrease', '-y', output], { timeout: 7000 });
          const img = await RawImage.fromBlob(new Blob([await readFile(output)], { type: 'image/jpeg' }));
          maximum = Math.max(maximum, score(await classifier(img, { top_k: null }), /^nsfw$/i));
          frames++;
        } catch { /* A clip may end before a requested frame. */ }
      }
      if (!frames || media.animated && frames < 2) throw new Error('frames unavailable');
      const decision = maximum >= .45 ? { review: true, media: true, reason: 'ИИ обнаружил возможный непристойный контент' } : null;
      if (media.key) {
        if (results.size >= 512) results.clear();
        results.set(media.key, decision);
      }
      return decision;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  void model('text-classification', 'onnx-community/rubert-tiny-toxicity-ONNX').catch(() => {});
  async function assess(message, groupId, { preview = false } = {}) {
    const media = mediaOf(message);
    let textDecision;
    try { textDecision = await checkText(message, groupId, preview); }
    catch {
      const text = message.text ?? message.caption ?? '';
      if (/(?:ты|вы).{0,30}(?:думать умеешь|думать умеете|ну и гений|вообще думаешь)/iu.test(text)) textDecision = { review: true, reason: 'Возможная пассивная агрессия' };
    }
    if (media) {
      try { return await checkMedia(media) || textDecision; }
      catch { return { review: true, media: true, reason: 'Медиа не удалось проверить автоматически' }; }
    }
    return textDecision;
  };
  assess.remember = remember;
  return assess;
}

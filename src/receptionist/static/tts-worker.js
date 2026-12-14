// Natural voice: Kokoro-82M (Apache-2.0) running in the browser through kokoro-js, in a worker so the page never
// stalls. The model (~90 MB, q8) downloads once from Hugging Face and is cached by the browser.
// Messages in:  {type:'load'} | {type:'gen', id, text, voice, speed, keep} | {type:'drop', upTo}
// Messages out: {type:'progress', pct} | {type:'ready', device} | {type:'audio', id, audio, sr} | {type:'error', id?, message}
const KOKORO = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js';
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

let tts = null;
let queue = Promise.resolve();
let dropUpTo = 0; // requests with a lower id were for speech that got interrupted: skip them

async function gpuOk() {
  try { return !!(self.navigator.gpu && await self.navigator.gpu.requestAdapter()); } catch (_) { return false; }
}

// GPU (WebGPU, fp32 as kokoro-js recommends; ~325 MB once) speaks 10x+ faster than real time. Without a GPU, the
// 8-bit model (~92 MB) on CPU threads runs about real time, so the page speaks in shorter chunks.
async function load(device, dtype) {
  const { KokoroTTS } = await import(KOKORO);
  const files = new Map();
  const progress_callback = (p) => {
    if (p.status !== 'progress' || !p.total) return;
    files.set(p.file, [p.loaded, p.total]);
    let a = 0, b = 0;
    for (const [l, t] of files.values()) { a += l; b += t; }
    postMessage({ type: 'progress', pct: Math.round((a / b) * 100) });
  };
  if (!device) device = (await gpuOk()) ? 'webgpu' : 'wasm';
  if (!dtype) dtype = device === 'webgpu' ? 'fp32' : 'q8';
  try {
    tts = await KokoroTTS.from_pretrained(MODEL, { dtype, device, progress_callback });
  } catch (e) {
    if (device !== 'webgpu') throw e;
    device = 'wasm'; dtype = 'q8'; files.clear();
    tts = await KokoroTTS.from_pretrained(MODEL, { dtype, device, progress_callback });
  }
  // warm up once so the first real sentence is not the slow one
  await tts.generate('Hello.', { voice: 'af_heart' });
  postMessage({ type: 'ready', device });
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'load') {
    load(m.device, m.dtype).catch((e) => postMessage({ type: 'error', message: String(e && e.message || e) }));
  } else if (m.type === 'drop') {
    dropUpTo = Math.max(dropUpTo, m.upTo);
  } else if (m.type === 'gen') {
    // one sentence at a time, in order
    queue = queue.then(async () => {
      if (m.id <= dropUpTo && !m.keep) { postMessage({ type: 'error', id: m.id, message: 'dropped' }); return; }
      try {
        const out = await tts.generate(m.text, { voice: m.voice || 'af_heart', speed: m.speed || 1 });
        postMessage({ type: 'audio', id: m.id, audio: out.audio, sr: out.sampling_rate }, [out.audio.buffer]);
      } catch (e) {
        postMessage({ type: 'error', id: m.id, message: String(e && e.message || e) });
      }
    });
  }
};

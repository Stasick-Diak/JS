import { bus } from './eventBus.js';

let audioCtx = null;
const buffers = {};

export async function initAudio(audioAssets) {
  // Web Audio вимагає жесту користувача для старту
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  
  // Декодуємо завантажені буфери
  for (const [key, arrayBuffer] of Object.entries(audioAssets)) {
    try {
      buffers[key] = await audioCtx.decodeAudioData(arrayBuffer);
    } catch (e) {
      console.warn(`Не вдалося декодувати звук: ${key}`);
    }
  }

  // Підписуємося на події гри (Decoupling)
  bus.addEventListener('fired', () => playSound('laser', 0.2));
  bus.addEventListener('exploded', () => playSound('laser', 0.8)); // Заглушка, якщо немає звуку вибуху
}

function playSound(key, volume = 1.0) {
  if (!audioCtx || audioCtx.state === 'suspended' || !buffers[key]) return;
  const source = audioCtx.createBufferSource();
  source.buffer = buffers[key];
  const gainNode = audioCtx.createGain();
  gainNode.gain.value = volume;
  source.connect(gainNode).connect(audioCtx.destination);
  source.start(0);
}
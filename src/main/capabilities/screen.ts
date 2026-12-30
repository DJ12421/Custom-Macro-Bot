import { app, nativeImage } from 'electron';
import { createWorker, OEM, type Worker } from 'tesseract.js';
import type { WindowInfo } from '../../shared/workflow';
import { runNative } from './native';

let ocrWorker: Promise<Worker> | undefined;
function worker() {
  if (ocrWorker) return ocrWorker;
  const initializing: Promise<Worker> = new Promise<Worker>((resolve, reject) => {
    void createWorker('eng', OEM.LSTM_ONLY, {
      langPath: app.isPackaged ? process.resourcesPath : app.getAppPath(),
      gzip: false,
      cacheMethod: 'none',
      errorHandler: (error) => reject(new Error(String(error))),
    }).then(resolve, reject);
  }).catch((error: unknown) => {
    if (ocrWorker === initializing) ocrWorker = undefined;
    throw error;
  });
  ocrWorker = initializing;
  return initializing;
}

type DetectionRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
  relativeTo?: 'target' | 'screen';
};

function crop(window: WindowInfo, region: DetectionRegion) {
  if (region.relativeTo === 'screen') return region;
  if (
    region.x + region.width > window.bounds.width ||
    region.y + region.height > window.bounds.height
  )
    throw new Error('Detection region is outside the target window');
  return {
    x: window.bounds.x + region.x,
    y: window.bounds.y + region.y,
    width: region.width,
    height: region.height,
  };
}

export async function captureRegion(window: WindowInfo, region: DetectionRegion): Promise<Buffer> {
  return (await captureDesktop(crop(window, region))).image.toPNG();
}

export async function captureDesktop(rect?: Electron.Rectangle, clip = false) {
  const args = rect
    ? [
        Math.floor(rect.x),
        Math.floor(rect.y),
        Math.ceil(rect.x + rect.width) - Math.floor(rect.x),
        Math.ceil(rect.y + rect.height) - Math.floor(rect.y),
      ].map(String)
    : [];
  const data = await runNative(clip ? 'preview' : 'capture', ...args);
  if (data.length < 16) throw new Error('Windows returned incomplete capture data');
  const x = data.readInt32LE(0);
  const y = data.readInt32LE(4);
  const width = data.readInt32LE(8);
  const height = data.readInt32LE(12);
  if (width <= 0 || height <= 0 || data.length !== 16 + 4 * width * height)
    throw new Error('Windows returned invalid capture dimensions');
  const image = nativeImage.createFromBitmap(data.subarray(16), { width, height });
  if (image.isEmpty()) throw new Error('Could not decode the captured area');
  return { image, bounds: { x, y, width, height } };
}

export type ColorMatchResult = {
  passed: boolean;
  matchedPixels: number;
  totalPixels: number;
  requiredPixels: number;
  bestDistance: number;
  closestColor: string;
};

function toHexChannel(value: number) {
  return value.toString(16).padStart(2, '0');
}

export function analyzeColor(png: Buffer, hex: string, tolerance: number): ColorMatchResult {
  const image = nativeImage.createFromBuffer(png);
  const bitmap = image.toBitmap();
  const [r, g, b] = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map((x) =>
    Number.parseInt(x!, 16),
  );
  let matchedPixels = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  let closestColor = '#000000';
  for (let i = 0; i < bitmap.length; i += 4) {
    const pixelB = bitmap[i]!;
    const pixelG = bitmap[i + 1]!;
    const pixelR = bitmap[i + 2]!;
    const distance = Math.hypot(pixelR - r!, pixelG - g!, pixelB - b!);
    if (distance < bestDistance) {
      bestDistance = distance;
      closestColor = `#${toHexChannel(pixelR)}${toHexChannel(pixelG)}${toHexChannel(pixelB)}`;
    }
    if (distance <= tolerance) matchedPixels++;
  }
  const totalPixels = bitmap.length / 4;
  const requiredPixels = Math.min(totalPixels, Math.max(8, Math.ceil(totalPixels * 0.001)));
  return {
    passed: totalPixels > 0 && matchedPixels >= requiredPixels,
    matchedPixels,
    totalPixels,
    requiredPixels,
    bestDistance,
    closestColor,
  };
}

export function containsColor(png: Buffer, hex: string, tolerance: number): boolean {
  return analyzeColor(png, hex, tolerance).passed;
}

export async function containsText(
  png: Buffer,
  expected: string,
  confidence: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await recognizeText(png, signal);
  return (
    result.confidence >= confidence && result.text.toLowerCase().includes(expected.toLowerCase())
  );
}

export async function recognizeText(png: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const current = worker();
  const task = current.then((worker) => {
    signal?.throwIfAborted();
    return worker.recognize(png);
  });
  if (!signal) {
    const { data } = await task;
    return { text: data.text.trim(), confidence: data.confidence };
  }
  let cancel: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      if (ocrWorker === current) ocrWorker = undefined;
      void current.then((worker) => worker.terminate()).catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
  const result = await Promise.race([task, aborted]).finally(() => {
    signal.removeEventListener('abort', cancel);
  });
  return { text: result.data.text.trim(), confidence: result.data.confidence };
}

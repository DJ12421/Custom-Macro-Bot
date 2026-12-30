import { mouse, providerRegistry } from '@nut-tree-fork/nut-js';
import { setTimeout as wait } from 'node:timers/promises';
import { runNative } from './native';
import type { WindowInfo, Workflow } from '../../shared/workflow';

export async function listWindows(): Promise<WindowInfo[]> {
  return JSON.parse((await runNative('windows')).toString('utf8')) as WindowInfo[];
}

export async function getWindow(id: number): Promise<WindowInfo | undefined> {
  if (!Number.isSafeInteger(id)) return undefined;
  return JSON.parse((await runNative('window', String(id))).toString('utf8')) ?? undefined;
}

function matches(window: WindowInfo, target: Workflow['target']) {
  return (
    window.processName.toLowerCase() === target.processName.toLowerCase() &&
    window.title.toLowerCase().includes(target.titlePattern.toLowerCase())
  );
}

export async function resolveTarget(selected: WindowInfo): Promise<WindowInfo> {
  const found = await getWindow(selected.id);
  if (
    !found ||
    found.processName !== selected.processName ||
    found.processId !== selected.processId
  )
    throw new Error('Target window is closed');
  if (found.minimized) throw new Error('Target window is minimized');
  if (!found.foreground) throw new Error('Target window lost focus; execution stopped');
  return found;
}

export async function focusSelectedWindow(selected: WindowInfo): Promise<WindowInfo> {
  const window = await getWindow(selected.id);
  if (
    !window ||
    window.processName !== selected.processName ||
    window.processId !== selected.processId
  )
    throw new Error('Selected target window is unavailable');
  if (window.foreground && !window.minimized) return window;
  const provider = providerRegistry.getWindow();
  if (window.minimized) {
    await runNative('restore', String(window.id), String(window.processId));
    await wait(100);
  }
  await provider.focusWindow(window.id);
  await wait(100);
  return resolveTarget(window);
}

export async function focusTarget(
  target: Workflow['target'],
  selection?: WindowInfo,
): Promise<WindowInfo> {
  if (selection) {
    if (!matches(selection, target))
      throw new Error('Selected window does not match this workflow');
    return focusSelectedWindow(selection);
  }
  const candidates = (await listWindows()).filter(
    (window) => window.processId !== process.pid && matches(window, target),
  );
  const exact = candidates.filter(
    (window) => window.title.toLowerCase() === target.titlePattern.toLowerCase(),
  );
  const matching = exact.length ? exact : candidates;
  const selected = matching[0];
  if (!selected) throw new Error('Target window is unavailable');
  if (matching.length > 1)
    throw new Error('Multiple windows match this workflow. Select one before running.');
  return focusSelectedWindow(selected);
}

export function relativeToScreen(window: WindowInfo, point: { x: number; y: number }) {
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x >= window.bounds.width ||
    y >= window.bounds.height
  )
    throw new Error(`Point (${point.x}, ${point.y}) is outside the target window`);
  return { x: window.bounds.x + x, y: window.bounds.y + y };
}

export async function getRelativeCursorPosition(window: WindowInfo) {
  const position = await mouse.getPosition();
  const x = Math.round(position.x - window.bounds.x);
  const y = Math.round(position.y - window.bounds.y);
  if (x < 0 || y < 0 || x >= window.bounds.width || y >= window.bounds.height) return undefined;
  return { x, y };
}

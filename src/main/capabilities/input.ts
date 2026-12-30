import { Button, Key, keyboard, mouse, Point, straightTo } from '@nut-tree-fork/nut-js';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseAccelerator } from '../../shared/accelerators';
import type { WorkflowNode, WindowInfo } from '../../shared/workflow';
import { relativeToScreen, resolveTarget } from './windows';

const heldButtons = new Set<Button>();
const heldKeys = new Set<Key>();
const button = Button.LEFT;
const aliases: Record<string, Key> = {
  Control: Key.LeftControl,
  Ctrl: Key.LeftControl,
  Shift: Key.LeftShift,
  Alt: Key.LeftAlt,
  Meta: Key.LeftWin,
  Win: Key.LeftWin,
  Super: Key.LeftWin,
  Command: Key.LeftWin,
  Cmd: Key.LeftWin,
  CmdOrCtrl: Key.LeftControl,
  CommandOrControl: Key.LeftControl,
  Option: Key.LeftAlt,
  AltGr: Key.RightAlt,
  Return: Key.Return,
  Enter: Key.Return,
  Esc: Key.Escape,
  Capslock: Key.CapsLock,
  Numlock: Key.NumLock,
  Scrolllock: Key.ScrollLock,
  PrintScreen: Key.Print,
  numdec: Key.Decimal,
  numadd: Key.Add,
  numsub: Key.Subtract,
  nummult: Key.Multiply,
  numdiv: Key.Divide,
  ArrowUp: Key.Up,
  ArrowDown: Key.Down,
  ArrowLeft: Key.Left,
  ArrowRight: Key.Right,
  Backquote: Key.Grave,
  '`': Key.Grave,
  Minus: Key.Minus,
  '-': Key.Minus,
  Equal: Key.Equal,
  '=': Key.Equal,
  Plus: Key.Equal,
  BracketLeft: Key.LeftBracket,
  '[': Key.LeftBracket,
  BracketRight: Key.RightBracket,
  ']': Key.RightBracket,
  Backslash: Key.Backslash,
  '\\': Key.Backslash,
  Semicolon: Key.Semicolon,
  ';': Key.Semicolon,
  Quote: Key.Quote,
  "'": Key.Quote,
  Comma: Key.Comma,
  ',': Key.Comma,
  Period: Key.Period,
  '.': Key.Period,
  Slash: Key.Slash,
  '/': Key.Slash,
  F8: Key.F8,
};
export const resolveKey = (name: string): Key | undefined => {
  const normalized = name.trim();
  if (/^[a-z]$/i.test(normalized))
    return (Key as unknown as Record<string, Key>)[normalized.toUpperCase()];
  if (/^[0-9]$/.test(normalized))
    return (Key as unknown as Record<string, Key>)[`Num${normalized}`];
  const numpad = /^num([0-9])$/.exec(normalized);
  const key =
    aliases[normalized] ??
    (Key as unknown as Record<string, Key>)[numpad ? `NumPad${numpad[1]}` : normalized];
  return typeof key === 'number' ? key : undefined;
};

async function at(win: WindowInfo, p: { x: number; y: number }) {
  const q = relativeToScreen(win, p);
  await mouse.setPosition(new Point(q.x, q.y));
}

async function moveTo(
  win: WindowInfo,
  point: { x: number; y: number },
  duration: number,
  signal: AbortSignal,
) {
  if (duration === 0) {
    await at(win, point);
    return;
  }
  const start = await mouse.getPosition();
  const end = relativeToScreen(win, point);
  const started = performance.now();
  let lastFocusCheck = started;
  for (;;) {
    signal.throwIfAborted();
    const now = performance.now();
    const progress = Math.min(1, (now - started) / duration);
    if (now - lastFocusCheck >= 100 || progress === 1) {
      const current = relativeToScreen(await resolveTarget(win), point);
      signal.throwIfAborted();
      if (current.x !== end.x || current.y !== end.y)
        throw new Error('The target window moved during a mouse action');
      lastFocusCheck = now;
    }
    await mouse.setPosition(
      new Point(
        Math.round(start.x + (end.x - start.x) * progress),
        Math.round(start.y + (end.y - start.y) * progress),
      ),
    );
    if (progress === 1) return;
    await sleep(16, undefined, { signal });
  }
}

async function prepareClick(win: WindowInfo, point: { x: number; y: number }, signal: AbortSignal) {
  const target = relativeToScreen(win, point);
  const targetPoint = new Point(target.x, target.y);
  await mouse.setPosition(targetPoint);
  await sleep(150, undefined, { signal });
  await mouse.move(
    straightTo(
      new Point(
        Math.min(target.x + 2, win.bounds.x + win.bounds.width - 1),
        Math.min(target.y + 2, win.bounds.y + win.bounds.height - 1),
      ),
    ),
  );
  await sleep(20, undefined, { signal });
  await mouse.move(straightTo(targetPoint));
  await sleep(100, undefined, { signal });
  const current = relativeToScreen(await resolveTarget(win), point);
  signal.throwIfAborted();
  if (current.x !== target.x || current.y !== target.y)
    throw new Error('The target window moved while preparing a click');
}

async function pressButton() {
  await mouse.pressButton(button);
  heldButtons.add(button);
}

async function releaseButton() {
  await mouse.releaseButton(button);
  heldButtons.delete(button);
}

async function tapKeys(keys: Key[], signal: AbortSignal) {
  for (const key of keys) {
    signal.throwIfAborted();
    await keyboard.pressKey(key);
    heldKeys.add(key);
  }
  for (const key of keys.reverse()) {
    await keyboard.releaseKey(key);
    heldKeys.delete(key);
  }
}

export async function performAction(
  node: Extract<WorkflowNode, { type: 'action' }>,
  win: WindowInfo,
  signal: AbortSignal,
) {
  if (node.point && !['click', 'doubleClick', 'scroll', 'move'].includes(node.kind))
    await at(win, node.point);
  signal.throwIfAborted();
  switch (node.kind) {
    case 'click':
      if (!node.point) throw new Error('Click requires a location');
      await prepareClick(win, node.point, signal);
      await pressButton();
      await releaseButton();
      break;
    case 'doubleClick':
      if (!node.point) throw new Error('Double click requires a location');
      await prepareClick(win, node.point, signal);
      await pressButton();
      await releaseButton();
      await sleep(30, undefined, { signal });
      await resolveTarget(win);
      signal.throwIfAborted();
      await pressButton();
      await releaseButton();
      break;
    case 'move':
      if (!node.point) throw new Error('Move requires a location');
      await moveTo(win, node.point, node.durationMs, signal);
      break;
    case 'mouseDown':
      await pressButton();
      break;
    case 'mouseUp':
      await releaseButton();
      break;
    case 'drag': {
      if (!node.endPoint) throw new Error('Drag requires an end point');
      const end = relativeToScreen(win, node.endPoint);
      await pressButton();
      signal.throwIfAborted();
      await mouse.move(straightTo(new Point(end.x, end.y)));
      await releaseButton();
      break;
    }
    case 'scroll': {
      if (!node.point) throw new Error('Scroll requires a location');
      await at(win, node.point);
      signal.throwIfAborted();
      const amount = node.amount ?? 1;
      if (amount < 0) await mouse.scrollUp(Math.abs(amount));
      else await mouse.scrollDown(amount);
      break;
    }
    case 'text': {
      let lastFocusCheck = performance.now();
      for (const character of node.value ?? '') {
        if (performance.now() - lastFocusCheck >= 100) {
          await resolveTarget(win);
          lastFocusCheck = performance.now();
        }
        signal.throwIfAborted();
        await keyboard.type(character);
      }
      break;
    }
    case 'key': {
      const key = resolveKey(node.value ?? '');
      if (key === undefined) throw new Error(`Unsupported key: ${node.value}`);
      await tapKeys([key], signal);
      break;
    }
    case 'shortcut': {
      const keys = parseAccelerator(node.value ?? '').map(resolveKey);
      if (!keys.length || keys.some((key) => key === undefined))
        throw new Error(`Unsupported shortcut: ${node.value}`);
      await tapKeys([...new Set(keys as Key[])], signal);
      break;
    }
  }
}
export async function releaseAllInput() {
  const results = await Promise.allSettled([
    ...(heldButtons.size ? [releaseButton()] : []),
    ...[...heldKeys].reverse().map(async (key) => {
      await keyboard.releaseKey(key);
      heldKeys.delete(key);
    }),
  ]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

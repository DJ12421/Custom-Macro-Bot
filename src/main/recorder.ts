import {
  uIOhook,
  UiohookKey,
  WheelDirection,
  type UiohookKeyboardEvent,
  type UiohookMouseEvent,
  type UiohookWheelEvent,
} from 'uiohook-napi';
import type { WorkflowNode, WindowInfo } from '../shared/workflow';
import { getWindow } from './capabilities/windows';
import { resolveKey } from './capabilities/input';

const modifierKeys = new Set<number>([
  UiohookKey.Ctrl,
  UiohookKey.CtrlRight,
  UiohookKey.Alt,
  UiohookKey.AltRight,
  UiohookKey.Shift,
  UiohookKey.ShiftRight,
  UiohookKey.Meta,
  UiohookKey.MetaRight,
]);
const keyName = (keycode: number): string =>
  Object.entries(UiohookKey).find(([, value]) => value === keycode)?.[0] ?? `Key${keycode}`;
const keyAliases: Record<string, string> = {
  Numpad0: 'NumPad0',
  Numpad1: 'NumPad1',
  Numpad2: 'NumPad2',
  Numpad3: 'NumPad3',
  Numpad4: 'NumPad4',
  Numpad5: 'NumPad5',
  Numpad6: 'NumPad6',
  Numpad7: 'NumPad7',
  Numpad8: 'NumPad8',
  Numpad9: 'NumPad9',
  NumpadAdd: 'Add',
  NumpadSubtract: 'Subtract',
  NumpadMultiply: 'Multiply',
  NumpadDivide: 'Divide',
  NumpadDecimal: 'Decimal',
};

type RecordedAction = Omit<
  Extract<WorkflowNode, { type: 'action' }>,
  'id' | 'type' | 'position' | 'durationMs'
>;

export class Recorder {
  private events: WorkflowNode[] = [];
  private last = 0;
  private window: WindowInfo | undefined;
  private pending = Promise.resolve();
  private snapshot: ReturnType<typeof getWindow> | undefined;
  private stopping = false;

  get running() {
    return this.window !== undefined;
  }

  start(window: WindowInfo) {
    if (this.running) throw new Error('Recorder is already running');
    this.window = window;
    this.pending = Promise.resolve();
    this.last = performance.now();
    uIOhook.on('click', this.click);
    uIOhook.on('wheel', this.wheel);
    uIOhook.on('keydown', this.keydown);
    try {
      uIOhook.start();
    } catch (error) {
      this.detach();
      this.window = undefined;
      throw error;
    }
  }

  private click = (event: UiohookMouseEvent) => {
    if (event.button === 1)
      this.enqueue({ label: 'Click', kind: 'click', point: { x: event.x, y: event.y } });
  };

  private wheel = (event: UiohookWheelEvent) => {
    if (event.direction !== WheelDirection.VERTICAL || !event.rotation) return;
    this.enqueue({
      label: 'Scroll',
      kind: 'scroll',
      point: { x: event.x, y: event.y },
      amount: event.rotation,
    });
  };

  private keydown = (event: UiohookKeyboardEvent) => {
    if (modifierKeys.has(event.keycode)) return;
    const name = keyName(event.keycode);
    const key = keyAliases[name] ?? name;
    if (resolveKey(key) === undefined) return;
    const value = [
      event.ctrlKey ? 'Control' : undefined,
      event.altKey ? 'Alt' : undefined,
      event.shiftKey ? 'Shift' : undefined,
      event.metaKey ? 'Meta' : undefined,
      key,
    ]
      .filter(Boolean)
      .join('+');
    this.enqueue({ label: `Shortcut ${value}`, kind: 'shortcut', value });
  };

  private enqueue(action: RecordedAction) {
    const selected = this.window;
    if (!selected || this.stopping) return;
    const time = performance.now();
    this.snapshot ??= getWindow(selected.id)
      .catch(() => undefined)
      .finally(() => {
        this.snapshot = undefined;
      });
    const snapshot = this.snapshot;
    this.pending = this.pending.then(async () => {
      const window = await snapshot;
      if (!window?.foreground || window.minimized || window.processId !== selected.processId)
        return;
      if (action.point) {
        const { x, y, width, height } = window.bounds;
        const point = { x: action.point.x - x, y: action.point.y - y };
        if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) return;
        action = { ...action, point };
      }
      const milliseconds = Math.min(3_600_000, Math.round(time - this.last));
      this.last = time;
      if (milliseconds > 50) {
        this.events.push({
          id: crypto.randomUUID(),
          type: 'delay',
          label: `Wait ${milliseconds}ms`,
          position: { x: 0, y: 0 },
          milliseconds,
        });
      }
      this.events.push({
        ...action,
        id: crypto.randomUUID(),
        type: 'action',
        position: { x: 0, y: 0 },
        durationMs: 0,
      });
    });
  }

  private detach() {
    uIOhook.removeListener('click', this.click);
    uIOhook.removeListener('wheel', this.wheel);
    uIOhook.removeListener('keydown', this.keydown);
  }

  async stop() {
    if (!this.running || this.stopping) return [];
    this.stopping = true;
    this.detach();
    try {
      uIOhook.stop();
      await this.pending;
      return this.events;
    } finally {
      this.events = [];
      this.window = undefined;
      this.stopping = false;
    }
  }
}

import { app, BrowserWindow, dialog, globalShortcut, ipcMain, screen, shell } from 'electron';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeAcceleratorForElectron } from '../shared/accelerators';
import { colorRegionSchema, regionSchema, workflowSchema, type RunLog } from '../shared/workflow';
import { WorkflowEngine } from './engine';
import {
  focusSelectedWindow,
  getRelativeCursorPosition,
  getWindow,
  listWindows,
} from './capabilities/windows';
import { createStorage, themeSchema, workflowFilename } from './storage';
import type { WindowInfo } from '../shared/workflow';
import { Recorder } from './recorder';
import { pickPoint, pickRegion, pickScreenRegion, preparePicker } from './regionPicker';
import { analyzeColor, captureRegion, recognizeText } from './capabilities/screen';

const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();

let mainWindow: BrowserWindow | undefined;
let knownWindows: WindowInfo[] = [];
let workflowFile: string | undefined;
let desktopOperation = false;
let quitting = false;
let activeRun: Promise<void> | undefined;
let windowSave = Promise.resolve();
const recorder = new Recorder();
const storage = createStorage(app.getPath('userData'));
const windowIconPath = path.join(app.getAppPath(), 'assets', 'icon.ico');
const send = (channel: string, payload: unknown) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

async function withIdleDesktop<T>(operation: () => Promise<T>) {
  if (desktopOperation || activeRun || recorder.running)
    throw new Error('Finish the current operation first');
  desktopOperation = true;
  try {
    return await operation();
  } finally {
    desktopOperation = false;
  }
}

function selectedWindow(id: number) {
  const window = knownWindows.find((item) => item.id === id);
  if (!window) throw new Error('Selected window is unavailable. Refresh the window list.');
  return window;
}

async function rememberWorkflow(file: string) {
  workflowFile = file;
  await storage.update({ lastDirectory: path.dirname(file) }).catch(console.error);
}

const engine = new WorkflowEngine(
  (log: RunLog) => send('macro:log', log),
  (running, activeNodeId) =>
    send('macro:state', { running, ...(activeNodeId ? { activeNodeId } : {}) }),
);

function createWindow() {
  const { bounds, maximized } = storage.preferences;
  const onScreen =
    bounds &&
    screen
      .getAllDisplays()
      .some(
        ({ workArea }) =>
          bounds.x < workArea.x + workArea.width - 80 &&
          bounds.x + bounds.width > workArea.x + 80 &&
          bounds.y >= workArea.y &&
          bounds.y < workArea.y + workArea.height - 40,
      );
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    ...(onScreen ? bounds : {}),
    minWidth: 820,
    minHeight: 560,
    resizable: true,
    autoHideMenuBar: true,
    backgroundColor: '#111827',
    icon: windowIconPath,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  if (maximized) window.maximize();
  window.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question',
      buttons: ['Keep editing', 'Discard changes'],
      defaultId: 0,
      cancelId: 0,
      message: 'Close this workflow without saving?',
    });
    if (choice === 1) event.preventDefault();
  });
  window.on('close', () => {
    windowSave = storage
      .update({
        bounds: window.getNormalBounds(),
        maximized: window.isMaximized(),
      })
      .catch(console.error);
  });
  window.on('closed', () => {
    mainWindow = undefined;
  });
  const dev = process.env.VITE_DEV_SERVER_URL;
  if (dev) void window.loadURL(dev);
  else void window.loadFile(path.join(__dirname, '../../renderer/index.html'));
}

app.on('second-instance', () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
});

app.whenReady().then(async () => {
  if (!ownsInstance) return;
  try {
    await storage.initialize();
  } catch (error) {
    dialog.showErrorBox('Could not open app storage', String(error));
    app.quit();
    return;
  }
  createWindow();
  if (mainWindow) preparePicker(mainWindow);
  ipcMain.handle('preferences:get', () => ({ theme: storage.preferences.theme }));
  ipcMain.handle('preferences:theme', (_event, raw) =>
    storage.update({ theme: themeSchema.parse(raw) }),
  );
  ipcMain.handle('windows:list', async () => {
    knownWindows = (await listWindows()).filter((window) => window.processId !== process.pid);
    return knownWindows;
  });
  ipcMain.handle('workflow:folder', async () => {
    const error = await shell.openPath(storage.workflows);
    if (error) throw new Error(error);
  });
  ipcMain.handle('workflow:new', () =>
    withIdleDesktop(async () => {
      workflowFile = undefined;
    }),
  );
  ipcMain.handle('workflow:save', (_event, raw, saveAs) =>
    withIdleDesktop(async () => {
      const workflow = workflowSchema.parse(raw);
      let file = workflowFile;
      if (!file || saveAs === true) {
        if (!mainWindow) throw new Error('Editor is unavailable');
        const result = await dialog.showSaveDialog(mainWindow, {
          filters: [{ name: 'Macro workflow', extensions: ['json'] }],
          defaultPath:
            file ??
            path.join(
              storage.preferences.lastDirectory ?? storage.workflows,
              workflowFilename(workflow.name),
            ),
        });
        if (result.canceled || !result.filePath) return { canceled: true };
        file = result.filePath;
      }
      await storage.saveWorkflow(file, workflow);
      await rememberWorkflow(file);
      return { canceled: false, path: file };
    }),
  );
  ipcMain.handle('workflow:load', () =>
    withIdleDesktop(async () => {
      if (!mainWindow) throw new Error('Editor is unavailable');
      const result = await dialog.showOpenDialog(mainWindow, {
        defaultPath: storage.preferences.lastDirectory ?? storage.workflows,
        properties: ['openFile'],
        filters: [{ name: 'Macro workflow', extensions: ['json'] }],
      });
      const file = result.filePaths[0];
      if (result.canceled || !file) return { canceled: true };
      const workflow = await storage.loadWorkflow(file);
      await rememberWorkflow(file);
      return { canceled: false, path: file, workflow };
    }),
  );
  ipcMain.handle('macro:run', async (_event, raw, windowId?: number) => {
    if (activeRun || desktopOperation || recorder.running)
      throw new Error('Finish the current operation first');
    const workflow = workflowSchema.parse(raw);
    const selection = windowId === undefined ? undefined : selectedWindow(windowId);
    const emergencyHotkey = normalizeAcceleratorForElectron(workflow.safety.emergencyHotkey);
    const stop = () => engine.stop();
    if (!globalShortcut.register(emergencyHotkey, stop))
      throw new Error(`Could not register emergency hotkey ${workflow.safety.emergencyHotkey}`);
    try {
      activeRun = engine.run(workflow, selection);
      await activeRun;
    } finally {
      globalShortcut.unregister(emergencyHotkey);
      activeRun = undefined;
    }
  });
  ipcMain.handle('macro:stop', () => engine.stop());
  ipcMain.handle('record:start', (_event, id: number) =>
    withIdleDesktop(async () => {
      recorder.start(await focusSelectedWindow(selectedWindow(id)));
    }),
  );
  ipcMain.handle('record:stop', () => recorder.stop());
  ipcMain.handle('logs:open', async (_event, raw: unknown) => {
    if (!Array.isArray(raw)) throw new Error('Invalid log data');
    const logs = raw.filter(
      (entry): entry is RunLog =>
        !!entry &&
        typeof entry === 'object' &&
        typeof (entry as RunLog).timestamp === 'string' &&
        typeof (entry as RunLog).message === 'string' &&
        ['info', 'error'].includes((entry as RunLog).level),
    );
    const directory = path.join(app.getPath('userData'), 'logs');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'latest-macro.log');
    const contents = logs
      .map(
        (entry) =>
          `[${entry.timestamp}] [${entry.level.toUpperCase()}]${entry.nodeId ? ` [node:${entry.nodeId}]` : ''} ${entry.message}`,
      )
      .join('\n');
    await writeFile(file, `${contents}\n`, 'utf8');
    const openError = await shell.openPath(file);
    if (openError) throw new Error(openError);
    return { path: file };
  });
  ipcMain.handle('region:pick', (_event, id: number) =>
    withIdleDesktop(async () => {
      if (!mainWindow) throw new Error('Editor is unavailable');
      return pickRegion(mainWindow, await focusSelectedWindow(selectedWindow(id)));
    }),
  );
  ipcMain.handle('region:pick-screen', (_event, id: number) =>
    withIdleDesktop(async () => {
      if (!mainWindow) throw new Error('Editor is unavailable');
      await focusSelectedWindow(selectedWindow(id));
      return pickScreenRegion(mainWindow);
    }),
  );
  ipcMain.handle('point:pick', (_event, id: number) =>
    withIdleDesktop(async () => {
      if (!mainWindow) throw new Error('Editor is unavailable');
      return pickPoint(mainWindow, await focusSelectedWindow(selectedWindow(id)));
    }),
  );
  ipcMain.handle('cursor:relative', async (_event, id: number) => {
    const selected = selectedWindow(id);
    const current = await getWindow(id);
    if (!current || current.processId !== selected.processId) return undefined;
    return getRelativeCursorPosition(current);
  });
  ipcMain.handle(
    'text:debug',
    (_event, id: number, region, expected: string, minimumConfidence: number) =>
      withIdleDesktop(async () => {
        const win = selectedWindow(id);
        const validatedRegion = regionSchema.parse(region);
        if (typeof expected !== 'string' || expected.length === 0)
          throw new Error('Text to find cannot be empty');
        if (!Number.isFinite(minimumConfidence) || minimumConfidence < 0 || minimumConfidence > 100)
          throw new Error('Minimum confidence must be between 0 and 100');
        const focused = await focusSelectedWindow(win);
        const result = await recognizeText(await captureRegion(focused, validatedRegion));
        const textMatches = result.text.toLowerCase().includes(expected.toLowerCase());
        const confidenceMatches = result.confidence >= minimumConfidence;
        return {
          passed: textMatches && confidenceMatches,
          recognizedText: result.text,
          confidence: result.confidence,
          reason: !textMatches
            ? `OCR read this region at ${result.confidence.toFixed(1)}%, but the expected text was not found. The minimum applies to OCR confidence after the text matches.`
            : !confidenceMatches
              ? `Text matched, but confidence was below ${minimumConfidence}%.`
              : 'Expected text was found with sufficient confidence.',
        };
      }),
  );
  ipcMain.handle('color:debug', (_event, id: number, region, color: string, tolerance: number) =>
    withIdleDesktop(async () => {
      const win = selectedWindow(id);
      const validatedRegion = colorRegionSchema.parse(region);
      if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error('Color must be a hex value');
      if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255)
        throw new Error('Tolerance must be between 0 and 255');
      const focused =
        validatedRegion.relativeTo === 'screen' ? win : await focusSelectedWindow(win);
      const result = analyzeColor(await captureRegion(focused, validatedRegion), color, tolerance);
      return {
        passed: result.passed,
        matchedPixels: result.matchedPixels,
        totalPixels: result.totalPixels,
        requiredPixels: result.requiredPixels,
        closestColor: result.closestColor,
        bestDistance: result.bestDistance,
        reason: result.passed
          ? `Found ${result.matchedPixels} matching pixels for ${color}; at least ${result.requiredPixels} are required.`
          : `Only ${result.matchedPixels} matching pixels for ${color}; at least ${result.requiredPixels} are required. Closest sampled color was ${result.closestColor} at distance ${result.bestDistance.toFixed(1)}.`,
      };
    }),
  );
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  globalShortcut.unregisterAll();
  engine.stop();
  void Promise.allSettled([activeRun, windowSave, recorder.stop()]).then(() => {
    quitting = true;
    app.quit();
  });
});

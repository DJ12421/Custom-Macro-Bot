import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function runNative(...args: string[]): Promise<Buffer> {
  const { app } = await import('electron');
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, 'macro-native.exe')
    : path.join(
        app.getAppPath(),
        'native',
        'target',
        'x86_64-pc-windows-msvc',
        'release',
        'macro-native.exe',
      );
  const { stdout } = await execute(executable, args, {
    encoding: 'buffer',
    windowsHide: true,
    maxBuffer:
      args[0] === 'capture' || args[0] === 'preview' ? 128 * 1024 * 1024 + 16 : 8 * 1024 * 1024,
    timeout: 10_000,
  });
  return stdout;
}

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { workflowSchema } from '../shared/workflow';

export const themeSchema = z.enum(['midnight', 'graphite', 'slate', 'light']);
const preferencesSchema = z.object({
  theme: themeSchema.default('midnight'),
  bounds: z
    .object({
      x: z.number().int(),
      y: z.number().int(),
      width: z.number().int().min(820),
      height: z.number().int().min(560),
    })
    .optional(),
  maximized: z.boolean().default(false),
  lastDirectory: z.string().optional(),
});

async function writeAtomic(file: string, content: string) {
  const temporary = path.join(path.dirname(file), `.macro-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export function createStorage(directory: string) {
  const preferencesFile = path.join(directory, 'preferences.json');
  const workflows = path.join(directory, 'workflows');
  let preferences = preferencesSchema.parse({});
  let pending = Promise.resolve();
  return {
    workflows,
    async initialize() {
      try {
        preferences = preferencesSchema.parse(await readJson(preferencesFile));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          const backup = path.join(directory, `preferences.recovery-${randomUUID()}.json`);
          if (error instanceof SyntaxError || error instanceof z.ZodError)
            await rename(preferencesFile, backup);
          else throw error;
        }
      }
      await mkdir(workflows, { recursive: true });
      return preferences;
    },
    get preferences() {
      return preferences;
    },
    update(patch: Partial<z.input<typeof preferencesSchema>>) {
      const next = pending.then(async () => {
        const updated = preferencesSchema.parse({ ...preferences, ...patch });
        await writeAtomic(preferencesFile, `${JSON.stringify(updated, null, 2)}\n`);
        preferences = updated;
      });
      pending = next.catch(() => undefined);
      return next;
    },
    async loadWorkflow(file: string) {
      return workflowSchema.parse(await readJson(file));
    },
    async saveWorkflow(file: string, raw: unknown) {
      const workflow = workflowSchema.parse(raw);
      await writeAtomic(file, `${JSON.stringify(workflow, null, 2)}\n`);
    },
  };
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

export function workflowFilename(name: string) {
  const clean = Array.from(name, (character) =>
    character.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(character) ? '_' : character,
  )
    .join('')
    .slice(0, 120)
    .replace(/[. ]+$/, '');
  const base =
    clean && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(clean)
      ? clean
      : 'Untitled workflow';
  return `${base}.macro.json`;
}

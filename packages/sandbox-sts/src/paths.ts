import { join } from 'node:path';

export const ROOT = process.env.WORKSPACE_ROOT ?? '/workspace';

/** Shape of a `workspaceKey` or `taskId`; both become directory names. */
export const KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const lockFile = (name: string) => join(ROOT, 'locks', `${name}.lock`);
export const sessionDir = (workspaceKey: string, taskId: string) => join(ROOT, 'sessions', workspaceKey, taskId);
/** Records which repository or workspace a task directory was prepared from. */
export const sourceFile = (workspaceKey: string, taskId: string) => `${sessionDir(workspaceKey, taskId)}.source.json`;
export const refsDir = (workspaceKey: string, taskId: string) => join(ROOT, 'refs', workspaceKey, taskId);

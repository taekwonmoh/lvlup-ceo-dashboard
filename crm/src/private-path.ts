/**
 * Private loader inputs stay outside the git work tree.
 * Override and crosswalk files are mode 600. Nothing here prints file contents.
 */
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function insideGitWorkTree(filePath: string): boolean {
  let dir = resolve(filePath);
  try {
    if (!statSync(dir).isDirectory()) dir = dirname(dir);
  } catch {
    dir = dirname(dir);
  }
  for (let i = 0; i < 40; i++) {
    try {
      const git = statSync(join(dir, '.git'));
      if (git.isDirectory() || git.isFile()) return true;
    } catch {
      /* keep walking */
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

export function modeBits(filePath: string): number | null {
  try {
    return statSync(filePath).mode & 0o777;
  } catch {
    return null;
  }
}

/** Refuse a private input that sits in a repo, or that is not mode 600 when required. */
export function privateInputRefusal(filePath: string, requireMode600: boolean): string | null {
  if (!filePath) return 'path is required';
  if (insideGitWorkTree(filePath)) return 'input path is inside a git work tree';
  if (!requireMode600) return null;
  const mode = modeBits(filePath);
  if (mode == null) return 'input path could not be read';
  if (mode !== 0o600) return 'input file mode must be 600';
  return null;
}

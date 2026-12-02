import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ArtifactCheck =
  | { ok: true; artifacts: string[] }
  | { ok: false; reason: string; artifact?: string };

function escapesRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Checks that every required artifact of an acceptance criterion exists inside the
 * worktree that produced the verified run. Paths that leave the worktree — directly or
 * through a symlink — are rejected instead of silently passing, and a missing file is
 * a hard failure so an unproduced artifact can never be recorded as proof.
 */
export async function checkRequiredArtifacts(cwd: string, artifacts: string[]): Promise<ArtifactCheck> {
  if (!artifacts.length) return { ok: true, artifacts: [] };
  const root = resolve(cwd);
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, reason: `Worktree is not readable: ${root}` };
  }
  const found: string[] = [];
  for (const artifact of artifacts) {
    const candidate = resolve(root, artifact);
    if (escapesRoot(root, candidate)) {
      return { ok: false, reason: `Required artifact escapes the worktree: ${artifact}`, artifact };
    }
    let real: string | undefined;
    try {
      real = await realpath(candidate);
    } catch {
      real = undefined;
    }
    if (real && escapesRoot(realRoot, real)) {
      return { ok: false, reason: `Required artifact escapes the worktree: ${artifact}`, artifact };
    }
    const info = await stat(candidate).catch(() => null);
    if (!info || !info.isFile()) {
      return { ok: false, reason: `Required artifact is missing: ${artifact}`, artifact };
    }
    found.push(toPosix(relative(root, candidate)));
  }
  return { ok: true, artifacts: found };
}

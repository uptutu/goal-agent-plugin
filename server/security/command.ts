import { spawn } from "node:child_process";
import { DomainError } from "../errors";

export type CommandResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number };
export type CommandOptions = { cwd?: string; timeoutMs?: number; maxOutputBytes?: number };

export function redact(text: string): string {
  return text
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]");
}

export function runCommand(argv: string[], options: CommandOptions = {}): Promise<CommandResult> {
  if (!argv.length || !argv[0]) return Promise.reject(new DomainError("INVALID_INPUT", "Command argv is required"));
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: options.cwd, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let timedOut = false;
    const limit = options.maxOutputBytes ?? 1_000_000;
    const collect = (current: string, chunk: Buffer): string => {
      outputBytes += chunk.length;
      if (outputBytes > limit) return current + "\n[OUTPUT TRUNCATED]";
      return current + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = collect(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = collect(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already exited */ }
    }, options.timeoutMs ?? 300_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : code ?? 1, stdout: redact(stdout), stderr: redact(stderr), timedOut, durationMs: Date.now() - started });
    });
  });
}

import { spawn } from "node:child_process";
import { DomainError } from "../errors";

export type CommandResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number };
export type CommandOptions = { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; exactStdout?: boolean; input?: string };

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
    const child = spawn(argv[0], argv.slice(1), { cwd: options.cwd, shell: false, detached: process.platform !== "win32", stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let truncated = false;
    let timedOut = false;
    const limit = options.maxOutputBytes ?? 1_000_000;
    const collect = (chunks: Buffer[], chunk: Buffer): void => {
      const remaining = Math.max(0, limit - outputBytes);
      if (chunk.length > remaining) truncated = true;
      if (remaining) chunks.push(chunk.subarray(0, remaining));
      outputBytes += Math.min(remaining, chunk.length);
    };
    child.stdout!.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr!.on("data", (chunk: Buffer) => collect(stderr, chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already exited */ }
    }, options.timeoutMs ?? 300_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (options.exactStdout && truncated) return reject(new DomainError("VERIFICATION_FAILED", "Command output exceeded the limit for exact path verification"));
      const bytes = Buffer.concat(stdout);
      let text: string;
      try {
        text = options.exactStdout ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : redact(bytes.toString("utf8"));
      } catch {
        return reject(new DomainError("VERIFICATION_FAILED", "Command returned paths that cannot be verified as UTF-8"));
      }
      resolve({ exitCode: timedOut ? 124 : code ?? 1, stdout: text + (truncated ? "\n[OUTPUT TRUNCATED]" : ""), stderr: redact(Buffer.concat(stderr).toString("utf8")), timedOut, durationMs: Date.now() - started });
    });
  });
}

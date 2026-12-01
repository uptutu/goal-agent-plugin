import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { GoalSource } from "../../shared/model";
import { DomainError } from "../errors";

export type Gh = (argv: string[]) => Promise<string>;

export async function readSource(source: GoalSource, gh: Gh): Promise<{ title: string; text: string; url?: string }> {
  if (source.kind === "document") {
    if (!source.url || !source.url.startsWith("/")) throw new DomainError("INVALID_INPUT", "Document sources must be local absolute paths");
    const text = await readFile(resolve(source.url), "utf8");
    return { title: source.url.split("/").at(-1) ?? source.url, text, url: source.url };
  }
  if (source.kind === "issue") {
    const url = new URL(source.url ?? "");
    if (url.hostname !== "github.com") throw new DomainError("INVALID_INPUT", "Only GitHub issue URLs are supported");
    const [, owner, repo, , number] = url.pathname.split("/");
    if (!owner || !repo || !/^\d+$/.test(number ?? "")) throw new DomainError("INVALID_INPUT", "Invalid GitHub issue URL");
    const issue = JSON.parse(await gh(["issue", "view", number, "--repo", `${owner}/${repo}`, "--json", "title,body,url"])) as { title: string; body: string; url: string };
    return { title: issue.title, text: issue.body, url: issue.url };
  }
  return { title: "Manual goal", text: "" };
}

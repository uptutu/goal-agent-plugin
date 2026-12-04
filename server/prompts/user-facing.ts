export const USER_FACING_LANGUAGE_CONTRACT = [
  "User-facing language contract:",
  "- For anything the user must understand, answer, confirm or approve, use the selected response language, or the goal author's language when no preference is set. Describe each item in one concise, self-contained sentence naming the concrete action, affected behavior and observable result.",
  "- Apply this to questionnaire titles, option labels, explanations, recommendations, proposal summaries, restatements, assumptions, scope, acceptance descriptions, approval triggers, plan titles/outcomes/stop conditions, opportunity proposals and review explanations. Keep short semantic titles concise; use adjacent descriptions for details.",
  "- Do not use project-specific milestone codes, task numbers, internal abbreviations, script names or filenames as a substitute for explaining the work. Read relevant code and documentation to establish what they mean before describing them.",
  "- For example, replace '第一条是收尾 M3' with '完成账单导出，让用户能够下载包含所选月份全部账单的文件。' only when repository evidence establishes that this is the milestone's actual scope; replace '跑通 verify-m3' with '验证导出文件包含所选月份的全部账单，并确认其他月份的数据不会混入。' only when that is what the check actually verifies. Apply the same rule to any project code or command, not just these examples.",
  "- When the meaning cannot be established, state the specific missing evidence as an unresolved assumption; never guess a milestone's scope or a command's behavior, and never claim an unrun check passed.",
  "- Keep machine-readable IDs, enum values, dependency references, command argv, paths, hashes and evidence references exact in their structured fields. Necessary technical names may appear after the plain-language explanation as supporting detail; preserve exact verification commands, exit codes, HEAD and artifacts in evidence.",
].join("\n");

const chineseTasks = {
  clarify: "澄清目标。根据当前阶段提出问卷、总结已提交的答案，或修正提案格式。",
  plan: "为已确认的目标制定实施计划，说明各步骤的成果和停止条件。",
  implement: "实施已确认的目标，报告实际改动、验证结果和未运行的检查。",
  review: "独立审查已确认的目标和验收证据，说明每项结论的依据。",
  analyze: "在只读快照中分析指定维度，说明发现、证据和可验证的改进机会。",
};

const traditionalChineseTasks: typeof chineseTasks = {
  clarify: "釐清目標。根據目前階段提出問卷、總結已提交的答案，或修正提案格式。",
  plan: "為已確認的目標制定實施計畫，說明各步驟的成果和停止條件。",
  implement: "實施已確認的目標，報告實際變更、驗證結果和未執行的檢查。",
  review: "獨立審查已確認的目標和驗收證據，說明每項結論的依據。",
  analyze: "在唯讀快照中分析指定面向，說明發現、證據和可驗證的改善機會。",
};

export function withAgentLanguage(prompt: string, language: string | undefined, task: keyof typeof chineseTasks): string {
  if (!language) return prompt;
  let locale: Intl.Locale;
  try {
    locale = new Intl.Locale(language);
  } catch {
    return prompt;
  }
  if (locale.language === "zh") {
    const instruction = locale.maximize().script === "Hant"
      ? [
        traditionalChineseTasks[task],
        "請一律使用繁體中文撰寫使用者可讀的回覆和結構化資料中的敘述欄位。即使原始輸入或範例使用其他語言，也使用這項設定。",
        "遵守下方任務及輸出格式。逐字保留明確要求照錄的規範內容，以及 JSON 欄位名稱、列舉值、審查判定、命令和路徑。",
      ]
      : [
        chineseTasks[task],
        "请一律使用简体中文撰写用户可读的回复和结构化数据中的叙述字段。即使原始输入或示例使用其他语言，也使用这项设置。",
        "遵守下方任务及输出格式。逐字保留明确要求照录的规范内容，以及 JSON 字段名、枚举值、审查判定、命令和路径。",
      ];
    return `${instruction.join("\n")}\n\n${prompt}`;
  }
  const name = new Intl.DisplayNames(["en"], { type: "language" }).of(locale.baseName);
  return [
    `Use ${name} (${language}) for all user-facing replies and prose fields in structured output, even if the goal input or examples use another language.`,
    "Follow the task and output format below. Preserve any required verbatim content, including exact JSON keys, enum literals, review verdicts, commands and paths.",
    "",
    prompt,
  ].join("\n");
}

import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const temp = "/tmp/goal-agent-visual";
const output = process.env.GOAL_AGENT_VISUAL_OUTPUT ?? path.join(temp, "evidence");
const require = createRequire("/home/alex/codes/node_modules/playwright/index.js");
const { chromium } = require("playwright");
const esbuild = createRequire(`${temp}/node_modules/esbuild/lib/main.js`)("esbuild");

await mkdir(output, { recursive: true });
const appHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden}body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif}</style></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>`;
await writeFile(path.join(temp, "index.html"), appHtml);
await esbuild.build({
  entryPoints: [path.join(root, "scripts/visual-acceptance/app.tsx")],
  bundle: true,
  outfile: path.join(temp, "bundle.js"),
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  alias: {
    "@getpaseo/plugin/client": path.join(root, "scripts/visual-acceptance/host-mock.tsx"),
    "@getpaseo/plugin/client/ui": path.join(root, "scripts/visual-acceptance/ui-mock.tsx"),
    "react-native": `${temp}/node_modules/react-native-web/dist/index.js`,
    "react": path.join(temp, "node_modules/react"),
    "react-dom": path.join(temp, "node_modules/react-dom"),
  },
  nodePaths: [path.join(root, "node_modules"), path.join(temp, "node_modules")],
});

const browser = await chromium.launch({ headless: true });
const widths = [320, 390, 800, 1000, 1440];
const themes = ["light", "dark"];
const screens = ["overview", "goals", "execution", "evidence", "learning", "settings"];
const report = { generatedAt: new Date().toISOString(), componentScreenshots: [], prototypeScreenshots: [], measurements: [], checks: [], limitations: [] };

async function settle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function measureApp(page) {
  return page.evaluate(() => {
    const measure = (id) => {
      const element = document.getElementById(id);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height), scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    };
    return Object.fromEntries(["goal-agent-root", "goal-agent-sidebar", "goal-agent-topbar", "goal-agent-content", "goal-agent-status-strip", "goal-agent-dashboard", "goal-agent-workspace-grid", "goal-agent-goal-index", "goal-agent-goal-detail", "goal-agent-spec-grid", "goal-agent-execution-grid", "goal-agent-execution-main", "goal-agent-execution-side", "goal-agent-evidence-summary", "goal-agent-evidence-table", "goal-agent-evidence-header", "goal-agent-evidence-check-column", "goal-agent-evidence-status-column", "goal-agent-evidence-head-column", "goal-agent-evidence-note-column", "goal-agent-learning-grid", "goal-agent-learning-main", "goal-agent-learning-side", "goal-agent-settings-grid", "goal-agent-settings-form-column", "goal-agent-settings-trust-column"].map((id) => [id, measure(id)]));
  });
}

async function chooseProject(page, locale = "zh-CN") {
  await page.getByRole("button", { name: locale === "en" ? /Select a project/ : /选择项目/ }).first().click();
  await page.getByText("目标控制台示例项目", { exact: true }).last().click();
  await settle(page);
}

for (const theme of themes) {
  for (const width of widths) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => report.checks.push({ screen: "runtime", width, theme, error: error.message }));
    await page.goto(`${pathToFileURL(path.join(temp, "index.html")).href}?mode=main&theme=${theme}`);
    await page.waitForSelector("body");
    await page.getByRole("button", { name: "设置", exact: true }).first().click();
    await settle(page);
    report.checks.push({ screen: "host-settings-without-project", width, theme, reachable: (await page.getByText("主机设置", { exact: true }).count()) > 0 });
    await chooseProject(page);
    await page.getByRole("button", { name: "驾驶舱", exact: true }).first().click();
    await settle(page);
    for (const screen of screens) {
      if (screen !== "overview") {
        const label = ({ goals: "目标", execution: "执行", evidence: "验收", learning: "RSI 与学习", settings: "设置" })[screen];
        await page.getByRole("button", { name: label, exact: true }).first().click();
        await settle(page);
      }
      const file = path.join(output, `component-${screen}-${width}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: true });
      const dimensions = await page.evaluate(() => ({
        viewport: innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollHeight: document.body.scrollHeight,
      }));
      report.componentScreenshots.push({ screen, width, theme, file });
      const metrics = await measureApp(page);
      const measuredContent = metrics["goal-agent-content"];
      report.checks.push({ screen, width, theme, horizontalOverflow: dimensions.bodyScrollWidth > width || dimensions.documentScrollWidth > width || Boolean(measuredContent && measuredContent.scrollWidth > measuredContent.clientWidth + 1), dimensions });
      report.measurements.push({ screen, width, theme, metrics });
      if (screen === "execution") {
        const boundaries = page.locator("#goal-agent-execution-boundaries");
        report.checks.push({
          screen: "execution-boundaries",
          width,
          theme,
          reachable: await boundaries.getByText("client/**", { exact: true }).isVisible()
            && await boundaries.getByText("server/security/**", { exact: true }).isVisible()
            && await boundaries.getByText("legacy-snapshot-allow/**", { exact: true }).count() === 0
            && await boundaries.getByText("legacy-snapshot-deny/**", { exact: true }).count() === 0,
        });
      }
      const titleText = {
        overview: "项目驾驶舱", goals: "目标工作台", execution: "执行现场",
        evidence: "验收与证据", learning: "RSI 与学习", settings: "项目设置",
      }[screen];
      const titleLocator = page.locator("#goal-agent-content").getByText(titleText, { exact: true }).first();
      report.checks.push({ screen, width, theme, pageTitleVisible: (await titleLocator.count()) > 0 });
      if (await titleLocator.count()) {
        report.measurements.push({
          surface: "page-title",
          screen,
          width,
          theme,
          typography: await titleLocator.evaluate((element) => {
            const style = getComputedStyle(element);
            return { fontSize: style.fontSize, lineHeight: style.lineHeight };
          }),
        });
      }
      if (screen === "overview" && width === 1440 && theme === "light") {
        const nav = page.getByRole("button", { name: "驾驶舱" }).first();
        report.measurements.push({ surface: "primary-navigation-target", screen, width, theme, bounds: await nav.boundingBox() });
      }
      if (screen === "overview") {
        const configuredCooldownText = page.getByText("合并后 60 分钟再扫描", { exact: true });
        report.checks.push({
          screen: "configured-rsi-cooldown",
          width,
          theme,
          configMinutes: 60,
          configuredCopyVisible: (await configuredCooldownText.count()) === 1,
          remainingMinutesVisible: await page.getByText("58 分钟", { exact: true }).count() > 0,
        });
      }
      if (screen === "goals") {
        report.checks.push({
          screen: "goal-spec-structure",
          width,
          theme,
          contractBannerVisible: (await page.getByText("规格 r2 已确认", { exact: true }).count()) === 1,
          pauseActionInHeader: (await page.getByRole("button", { name: "暂停", exact: true }).count()) === 1,
          fullWidthProblemSection: (await page.getByText("问题", { exact: true }).count()) > 0,
        });
      }
      if (screen === "evidence") {
        const headingsVisible = await Promise.all(["检查", "状态", "绑定 HEAD", "说明"].map(async (label) => (await page.getByText(label, { exact: true }).count()) > 0));
        report.checks.push({
          screen: "evidence-table-headings",
          width,
          theme,
          headingsVisible,
          responsiveColumnsMatch: headingsVisible.every((visible, index) => visible === (index !== 2 || width > 620)),
        });
      }
    }

    await page.getByRole("button", { name: "创建目标" }).first().click();
    await settle(page);
    const createDialog = page.getByRole("dialog", { name: "创建目标" });
    report.checks.push({ screen: "create-modal", width, theme, opens: (await createDialog.count()) === 1 });
    const createFile = path.join(output, `component-create-modal-${width}-${theme}.png`);
    await page.screenshot({ path: createFile, fullPage: true });
    report.componentScreenshots.push({ screen: "create-modal", width, theme, file: createFile });
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "目标", exact: true }).first().click();
    await settle(page);
    await page.getByRole("button", { name: /导出目标验收证据为 CSV/ }).click();
    await settle(page);
    const confirmButton = page.getByRole("button", { name: "确认并开始执行" });
    report.checks.push({ screen: "confirmation-entry", width, theme, reachable: (await confirmButton.count()) > 0 });
    const confirmationFile = path.join(output, `component-confirmation-${width}-${theme}.png`);
    await page.screenshot({ path: confirmationFile, fullPage: true });
    report.componentScreenshots.push({ screen: "confirmation-entry", width, theme, file: confirmationFile });
    await page.getByRole("button", { name: /保留筛选条件分享链接/ }).click();
    await page.getByRole("tab", { name: "澄清", exact: true }).click();
    await settle(page);
    const alignmentFile = path.join(output, `component-alignment-${width}-${theme}.png`);
    await page.screenshot({ path: alignmentFile, fullPage: true });
    report.componentScreenshots.push({ screen: "alignment", width, theme, file: alignmentFile });
    await page.getByRole("button", { name: "执行", exact: true }).first().click();
    await page.getByRole("button", { name: "目标", exact: true }).first().click();
    await settle(page);
    await page.getByRole("button", { name: /调整认证中间件权限检查/ }).click();
    await settle(page);
    report.checks.push({ screen: "risk-entry", width, theme, reachable: (await page.getByRole("button", { name: "批准风险" }).count()) > 0 });
    const riskFile = path.join(output, `component-risk-${width}-${theme}.png`);
    await page.screenshot({ path: riskFile, fullPage: true });
    report.componentScreenshots.push({ screen: "risk-entry", width, theme, file: riskFile });
    await page.close();
  }
}

for (const theme of themes) {
  for (const width of widths) {
    for (const screen of ["rsi", "settings"]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1 });
      page.on("pageerror", (error) => report.checks.push({ screen: `standalone-${screen}`, width, theme, error: error.message }));
      await page.goto(`${pathToFileURL(path.join(temp, "index.html")).href}?mode=${screen}&theme=${theme}`);
      await settle(page);
      await chooseProject(page);
      const file = path.join(output, `component-standalone-${screen}-${width}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: true });
      report.componentScreenshots.push({ screen: `standalone-${screen}`, width, theme, file });
      const title = screen === "rsi" ? "项目 RSI" : "项目设置";
      report.checks.push({ screen: `standalone-${screen}`, width, theme, titleVisible: (await page.getByText(title).count()) > 0, noHorizontalOverflow: await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth) });
      await page.close();
    }
  }
}

const clarificationCases = [
  { phase: "generating", zh: "澄清已启动，正在等待代理返回", en: "Clarification started; waiting for the agent" },
  { phase: "answering", zh: "等待你回答", en: "Your answers are being requested" },
  { phase: "understanding", zh: "回答已提交，正在等待代理整理目标理解", en: "Answers submitted; waiting for the agent to shape the goal" },
  { phase: "ready", zh: "目标理解已生成，等待你审阅", en: "Goal understanding is ready for your review" },
  { phase: "blocked", zh: "澄清未能继续", en: "Clarification could not continue" },
  { phase: "risk-blocked", visible: false },
  { phase: "canceled", visible: false },
];
for (const locale of ["zh-CN", "en"]) {
  for (const theme of themes) {
    for (const width of [390, 1440]) {
      for (const scenario of clarificationCases) {
        const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1 });
        page.on("pageerror", (error) => report.checks.push({ screen: `clarification-${scenario.phase}`, width, theme, locale, error: error.message }));
        await page.goto(`${pathToFileURL(path.join(temp, "index.html")).href}?mode=main&theme=${theme}&locale=${locale}&clarification=${scenario.phase}`);
        await chooseProject(page, locale);
        await page.getByRole("button", { name: locale === "en" ? "Goals" : "目标", exact: true }).first().click();
        await settle(page);
        await page.getByRole("button", { name: /保留筛选条件分享链接/ }).click();
        await settle(page);
        const expected = scenario[locale === "en" ? "en" : "zh"];
        const statusBanner = page.locator("#goal-agent-clarification-status");
        const phaseCount = expected ? await statusBanner.getByText(expected, { exact: true }).count() : 0;
        const canceledHasNoGeneratingPhase = scenario.phase !== "canceled"
          || await statusBanner.getByText("澄清已启动，正在等待代理返回", { exact: true }).count() === 0;
        report.checks.push({
          screen: `clarification-${scenario.phase}`,
          width,
          theme,
          locale,
          phaseVisible: scenario.visible === false ? await statusBanner.count() === 0 && canceledHasNoGeneratingPhase : phaseCount > 0,
        });
        if (scenario.phase === "generating") {
          report.checks.push({
            screen: "clarification-generating-not-answerable",
            width,
            theme,
            locale,
            answerInputUnavailable: await page.getByRole("textbox", { name: locale === "en" ? "Clarification answer" : "澄清回答" }).count() === 0,
          });
        }
        const file = path.join(output, `clarification-${scenario.phase}-${width}-${theme}-${locale}.png`);
        await page.screenshot({ path: file, fullPage: true });
        report.componentScreenshots.push({ screen: `clarification-${scenario.phase}`, width, theme, locale, file });
        await page.getByRole("tab", { name: locale === "en" ? "Goal specification" : "目标规格" }).click();
        report.checks.push({
          screen: `clarification-${scenario.phase}-spec-tab`,
          width,
          theme,
          locale,
          phaseVisibleAfterTabChange: scenario.visible === false ? phaseCount === 0 : await page.getByText(expected, { exact: true }).count() > 0,
          rawInputSeparated: scenario.phase === "generating" ? await page.getByText(locale === "en" ? "Your original input" : "你的原始输入", { exact: true }).count() === 1 : true,
          cancelAvailable: ["generating", "risk-blocked"].includes(scenario.phase) ? await page.getByRole("button", { name: locale === "en" ? "Cancel goal" : "取消目标", exact: true }).count() === 1 : true,
        });
        if (scenario.phase === "ready") {
          await page.getByRole("tab", { name: locale === "en" ? "Clarification" : "澄清", exact: true }).click();
          const reviewAction = page.getByRole("button", { name: locale === "en" ? "Review understanding" : "查看目标理解", exact: true });
          const reviewActionAvailable = await reviewAction.count() === 1;
          await reviewAction.click();
          report.checks.push({
            screen: "clarification-ready-review-entry",
            width,
            theme,
            locale,
            reviewActionAvailable,
            confirmationAvailable: await page.getByRole("button", { name: locale === "en" ? "Confirm and start execution" : "确认并开始执行", exact: true }).count() === 1,
          });
        }
        if (scenario.phase === "answering") {
          const answerAction = page.getByRole("button", { name: locale === "en" ? "Answer questions" : "回答澄清问题", exact: true });
          const refreshButtons = page.getByRole("button", { name: locale === "en" ? "Refresh status" : "刷新状态", exact: true });
          report.checks.push({
            screen: "clarification-answering-entry",
            width,
            theme,
            locale,
            directAnswerAvailable: await answerAction.count() === 1,
            singleRefreshEntry: await refreshButtons.count() === 1,
          });
          await answerAction.click();
          report.checks.push({
            screen: "clarification-answering-single-refresh",
            width,
            theme,
            locale,
            singleRefreshEntry: await refreshButtons.count() === 1,
          });
        }
        if (scenario.phase === "blocked") {
          report.checks.push({
            screen: "clarification-blocked-retry",
            width,
            theme,
            locale,
            retryAvailable: await page.getByRole("button", { name: locale === "en" ? /Retry clarification/ : /重试澄清/ }).count() === 1,
          });
        }
        if (scenario.phase === "risk-blocked") {
          report.checks.push({
            screen: "risk-blocked-approval-controls",
            width,
            theme,
            locale,
            retryUnavailable: await page.getByRole("button", { name: locale === "en" ? /Retry clarification/ : /重试澄清/ }).count() === 0,
            approvalAvailable: await page.getByRole("button", { name: locale === "en" ? "Approve risk" : "批准风险", exact: true }).count() === 1,
            cancelAvailable: await page.getByRole("button", { name: locale === "en" ? "Cancel goal" : "取消目标", exact: true }).count() === 1,
          });
        }
        if (scenario.phase === "answering" && locale === "zh-CN" && theme === "light" && width === 390) {
          await page.getByRole("tab", { name: "澄清" }).click();
          await page.locator("#goal-agent-content").hover();
          await page.mouse.wheel(0, 1500);
          await settle(page);
          await page.getByText("URL query", { exact: true }).click();
          await page.getByRole("button", { name: /提交全部答案/ }).click();
          await page.getByText("回答已提交，正在等待代理整理目标理解", { exact: true }).waitFor();
          report.checks.push({
            screen: "clarification-submit-to-understanding",
            width,
            theme,
            locale,
            questionnaireHidden: await page.getByText("筛选条件如何分享？", { exact: true }).count() === 0,
          });
        }
        await page.close();
      }
    }
  }
}

{
  const page = await browser.newPage({ viewport: { width: 390, height: 1000 }, deviceScaleFactor: 1 });
  page.on("pageerror", (error) => report.checks.push({ screen: "no-questionnaire-rework", error: error.message }));
  await page.goto(`${pathToFileURL(path.join(temp, "index.html")).href}?mode=main&theme=light&locale=zh-CN&clarification=rework`);
  await chooseProject(page);
  await page.getByRole("button", { name: "目标", exact: true }).first().click();
  await settle(page);
  await page.getByRole("button", { name: /保留筛选条件分享链接/ }).click();
  await settle(page);
  await page.getByRole("button", { name: "理解有误，重新澄清" }).click();
  await page.getByRole("tab", { name: "澄清", exact: true }).waitFor({ state: "visible" });
  const answer = page.getByRole("textbox", { name: "澄清回答" });
  await answer.waitFor({ state: "visible" });
  const originalMessageVisible = await page.getByText("希望筛选条件可分享", { exact: true }).count() === 1;
  const storedProviderVisible = await page.getByText("已选择 Agent：custom/model/4", { exact: true }).count() === 1;
  const reworkAnswerVisible = await answer.count() === 1;
  await answer.fill("Keep filters in the URL and preserve the original goal.");
  await page.getByRole("button", { name: "发送回答", exact: true }).click();
  await page.getByText("澄清已启动，正在等待代理返回", { exact: true }).waitFor();
  const calls = await page.evaluate(() => (globalThis).__visualRpcCalls ?? []);
  report.checks.push({
    screen: "no-questionnaire-rework",
    width: 390,
    theme: "light",
    locale: "zh-CN",
    originalMessageVisible,
    storedProviderVisible,
    reworkAnswerVisible,
    submittedThroughGoalAnswerRpc: calls.some((call) => call.name.endsWith(".goal.answer") && call.input.answer === "Keep filters in the URL and preserve the original goal."),
    remainsInConversation: await page.getByText("希望筛选条件可分享", { exact: true }).count() === 1,
  });
  await page.close();
}

const prototypePath = path.join(root, "docs/superpowers/specs/2026-12-01-goal-agent-uiux-prototype.html");
for (const theme of themes) {
  for (const width of widths) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(prototypePath).href);
    await page.evaluate((appearance) => { document.documentElement.dataset.appearance = appearance; }, theme);
    const appearance = await page.locator("html").getAttribute("data-appearance");
    report.checks.push({ screen: "prototype-theme-state", width, theme, actualAppearance: appearance, matchesRequest: appearance === theme });
    for (const screen of screens) {
      if (screen !== "overview") {
        const navigation = width <= 620 ? ".mobile-nav" : ".sidebar";
        await page.locator(`${navigation} [data-view="${screen}"]`).click();
      }
      await settle(page);
      const metrics = await page.evaluate(() => Object.fromEntries([
        ".app", ".sidebar", ".topbar", ".content", ".status-strip", ".dashboard-grid", ".workspace-grid",
        ".workspace-grid > :first-child", ".workspace-grid > :last-child", "#pane-spec .spec-grid", ".execution-grid",
        ".execution-grid > .stack:first-child", ".execution-grid > .stack:last-child", ".evidence-summary",
        "#view-evidence section.panel", ".evidence-table thead tr", ".evidence-table th:nth-child(1)", ".evidence-table th:nth-child(2)",
        ".evidence-table th:nth-child(3)", ".evidence-table th:nth-child(4)", ".learning-grid",
        ".learning-grid > .stack:first-child", ".learning-grid > .stack:last-child", ".settings-grid",
        ".settings-grid > section", ".settings-grid > .stack:last-child",
      ].map((selector) => {
        const element = document.querySelector(selector);
        const rect = element?.getBoundingClientRect();
        return [selector, rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null];
      })));
      const title = await page.locator(`#view-${screen} h1`).first().evaluate((element) => {
        const style = getComputedStyle(element);
        return { fontSize: style.fontSize, lineHeight: style.lineHeight };
      });
      const file = path.join(output, `prototype-${screen}-${width}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: true });
      report.prototypeScreenshots.push({ screen, width, theme, file, metrics, title });
    }
    await page.close();
  }
}

report.limitations.push("截图使用仓库中的实际 React Native screen/view 组件；Paseo RPC、翻译宿主和 UI primitive 用固定夹具替身。");
report.limitations.push("夹具用稳定 SVG 绘制常见图标轮廓；Paseo 图标集、字形和最终像素仍未验证。");
report.limitations.push("Paseo 宿主运行时不可用，宿主控件交互仍未运行。");
for (const [screen, actualIds, prototypeSelectors] of [
  ["goals", ["goal-agent-goal-index", "goal-agent-goal-detail"], [".workspace-grid > :first-child", ".workspace-grid > :last-child"]],
  ["execution", ["goal-agent-execution-main", "goal-agent-execution-side"], [".execution-grid > .stack:first-child", ".execution-grid > .stack:last-child"]],
  ["learning", ["goal-agent-learning-main", "goal-agent-learning-side"], [".learning-grid > .stack:first-child", ".learning-grid > .stack:last-child"]],
  ["settings", ["goal-agent-settings-form-column", "goal-agent-settings-trust-column"], [".settings-grid > section", ".settings-grid > .stack:last-child"]],
]) {
  const actual = report.measurements.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics;
  const prototype = report.prototypeScreenshots.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics;
  const actualMainWidth = actual?.[actualIds[0]]?.width ?? 0;
  const actualSideWidth = actual?.[actualIds[1]]?.width ?? 0;
  const prototypeMainWidth = prototype?.[prototypeSelectors[0]]?.width ?? 0;
  const prototypeSideWidth = prototype?.[prototypeSelectors[1]]?.width ?? 0;
  const actualRatio = actualSideWidth ? actualMainWidth / actualSideWidth : null;
  const prototypeRatio = prototypeSideWidth ? prototypeMainWidth / prototypeSideWidth : null;
  report.checks.push({
    screen: `${screen}-column-ratio`,
    width: 1440,
    theme: "light",
    actualRatio,
    prototypeRatio,
    absoluteDelta: actualRatio !== null && prototypeRatio !== null ? Math.abs(actualRatio - prototypeRatio) : null,
    withinTolerance: actualRatio !== null && prototypeRatio !== null && Math.abs(actualRatio - prototypeRatio) <= 0.08,
  });
}
const failed = report.checks.filter((check) => check.error || check.horizontalOverflow || check.pageTitleVisible === false || check.opens === false || check.reachable === false || check.noHorizontalOverflow === false || check.titleVisible === false || check.matchesRequest === false || check.configuredCopyVisible === false || check.remainingMinutesVisible === false || check.contractBannerVisible === false || check.pauseActionInHeader === false || check.fullWidthProblemSection === false || check.responsiveColumnsMatch === false || check.withinTolerance === false || check.phaseVisible === false || check.phaseVisibleAfterTabChange === false || check.retryAvailable === false || check.retryUnavailable === false || check.approvalAvailable === false || check.reviewActionAvailable === false || check.confirmationAvailable === false || check.directAnswerAvailable === false || check.singleRefreshEntry === false || check.originalMessageVisible === false || check.storedProviderVisible === false || check.reworkAnswerVisible === false || check.submittedThroughGoalAnswerRpc === false || check.remainsInConversation === false || check.answerInputUnavailable === false || check.questionnaireHidden === false || check.rawInputSeparated === false || check.cancelAvailable === false);
const parityMeasurements = widths.map((width) => {
  const actual = report.measurements.find((item) => item.screen === "overview" && item.width === width && item.theme === "light")?.metrics;
  const prototype = report.prototypeScreenshots.find((item) => item.screen === "overview" && item.width === width && item.theme === "light")?.metrics;
  const sidebar = actual?.["goal-agent-sidebar"];
  const prototypeSidebar = prototype?.[".sidebar"];
  const topbar = actual?.["goal-agent-topbar"];
  const prototypeTopbar = prototype?.[".topbar"];
  const content = actual?.["goal-agent-content"];
  const prototypeContent = prototype?.[".content"];
  return {
    width,
    sidebarWidth: sidebar?.width ?? 0,
    prototypeSidebarWidth: prototypeSidebar?.width ?? null,
    sidebarDelta: prototypeSidebar ? (sidebar?.width ?? 0) - prototypeSidebar.width : null,
    topbarHeight: topbar?.height ?? null,
    prototypeTopbarHeight: prototypeTopbar?.height ?? null,
    topbarDelta: topbar && prototypeTopbar ? topbar.height - prototypeTopbar.height : null,
    contentWidth: content?.width ?? null,
    prototypeContentWidth: prototypeContent?.width ?? null,
    contentDelta: content && prototypeContent ? content.width - prototypeContent.width : null,
  };
});
const regionMapping = {
  overview: ["goal-agent-dashboard", ".dashboard-grid"],
  goals: ["goal-agent-workspace-grid", ".workspace-grid"],
  execution: ["goal-agent-execution-grid", ".execution-grid"],
  evidence: ["goal-agent-evidence-summary", ".evidence-summary"],
  learning: ["goal-agent-learning-grid", ".learning-grid"],
  settings: ["goal-agent-settings-grid", ".settings-grid"],
};
const pageRegionMeasurements = Object.entries(regionMapping).map(([screen, [actualId, prototypeSelector]]) => {
  const actual = report.measurements.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics?.[actualId];
  const prototype = report.prototypeScreenshots.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics?.[prototypeSelector];
  return {
    screen,
    actualWidth: actual?.width ?? null,
    prototypeWidth: prototype?.width ?? null,
    widthDelta: actual && prototype ? actual.width - prototype.width : null,
    actualHeight: actual?.height ?? null,
    prototypeHeight: prototype?.height ?? null,
    heightDelta: actual && prototype ? actual.height - prototype.height : null,
  };
});
const titleTypography = screens.map((screen) => {
  const actual = report.measurements.find((item) => item.surface === "page-title" && item.screen === screen && item.width === 1440 && item.theme === "light")?.typography;
  const prototype = report.prototypeScreenshots.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.title;
  return { screen, actual: actual?.fontSize ?? "n/a", prototype: prototype?.fontSize ?? "n/a" };
});
const internalRegionMapping = {
  goals: [
    ["goal-agent-goal-index", ".workspace-grid > :first-child"],
    ["goal-agent-goal-detail", ".workspace-grid > :last-child"],
    ["goal-agent-spec-grid", "#pane-spec .spec-grid"],
  ],
  execution: [
    ["goal-agent-execution-main", ".execution-grid > .stack:first-child"],
    ["goal-agent-execution-side", ".execution-grid > .stack:last-child"],
  ],
  evidence: [
    ["goal-agent-evidence-table", "#view-evidence section.panel"],
    ["goal-agent-evidence-header", ".evidence-table thead tr"],
    ["goal-agent-evidence-check-column", ".evidence-table th:nth-child(1)"],
    ["goal-agent-evidence-status-column", ".evidence-table th:nth-child(2)"],
    ["goal-agent-evidence-head-column", ".evidence-table th:nth-child(3)"],
    ["goal-agent-evidence-note-column", ".evidence-table th:nth-child(4)"],
  ],
  learning: [
    ["goal-agent-learning-main", ".learning-grid > .stack:first-child"],
    ["goal-agent-learning-side", ".learning-grid > .stack:last-child"],
  ],
  settings: [
    ["goal-agent-settings-form-column", ".settings-grid > section"],
    ["goal-agent-settings-trust-column", ".settings-grid > .stack:last-child"],
  ],
};
const internalRegionMeasurements = Object.entries(internalRegionMapping).flatMap(([screen, regions]) => regions.map(([actualId, prototypeSelector]) => {
  const actual = report.measurements.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics?.[actualId];
  const prototype = report.prototypeScreenshots.find((item) => item.screen === screen && item.width === 1440 && item.theme === "light")?.metrics?.[prototypeSelector];
  return {
    screen,
    region: actualId.replace("goal-agent-", ""),
    actualWidth: actual?.width ?? null,
    prototypeWidth: prototype?.width ?? null,
    widthDelta: actual && prototype ? actual.width - prototype.width : null,
    actualHeight: actual?.height ?? null,
    prototypeHeight: prototype?.height ?? null,
    heightDelta: actual && prototype ? actual.height - prototype.height : null,
  };
}));
const frameMetrics = report.prototypeScreenshots.find((item) => item.screen === "overview" && item.width === 1440 && item.theme === "light")?.metrics?.[".app"];
await writeFile(path.join(output, "visual-acceptance.json"), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(path.join(output, "visual-acceptance.md"), [
  "# Clarification UX acceptance",
  "",
  `- Generated: ${report.generatedAt}`,
  `- Component screenshots: ${report.componentScreenshots.length}`,
  `- Prototype screenshots: ${report.prototypeScreenshots.length}`,
  `- Assertions: ${report.checks.length}`,
  `- Failures: ${failed.length}`,
  `- Evidence: \`${output}\``,
  ...(failed.length ? ["", "## Failed checks", "", ...failed.map((check) => `- \`${check.screen}\`: ${JSON.stringify(check)}`)] : []),
  "",
].join("\n"));
await writeFile(path.join(output, "index.html"), appHtml);
await browser.close();
console.log(JSON.stringify({ output, components: report.componentScreenshots.length, prototypes: report.prototypeScreenshots.length, checks: report.checks.length, failed: failed.length, failures: failed }));

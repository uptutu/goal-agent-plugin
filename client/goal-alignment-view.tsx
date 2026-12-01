import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { ClarificationAnswer, GoalSpec } from "../shared/model";
import { goalActionRpc, goalConfirmRpc, goalQuestionnaireDraftRpc, goalQuestionnaireRpc } from "../shared/rpc";
import type { GoalRow } from "../shared/snapshot";
import type { GoalAgentTheme } from "./theme";
import { canSubmitQuestionnaire, editableSpec, initialAnswers, lines } from "./goal-alignment";

type Props = { goal: GoalRow; theme: GoalAgentTheme; onChanged: () => void };

export function GoalAlignment({ goal, theme, onChanged }: Props) {
  const questionnaire = goal.questionnaire;
  const contentKey = `${goal.id}:${JSON.stringify(questionnaire?.questions.map((question) => question.id) ?? [])}`;
  const [loadedKey, setLoadedKey] = useState(contentKey);
  const [answers, setAnswers] = useState<ClarificationAnswer[]>(() => initialAnswers(questionnaire?.questions ?? [], goal.questionnaireAnswers));
  const [savedAnswers, setSavedAnswers] = useState(goal.questionnaireAnswers);
  if (loadedKey !== contentKey) {
    setLoadedKey(contentKey);
    setAnswers(initialAnswers(questionnaire?.questions ?? [], goal.questionnaireAnswers));
    setSavedAnswers(goal.questionnaireAnswers);
  }
  const submit = useMutation({
    mutationFn: () => questionnaireRpc({ goalId: goal.id, answers }),
    onSuccess: () => { setSavedAnswers(answers); onChanged(); }, onError: (error) => toast.error(String(error)),
  });
  const questionnaireRpc = useRpc(goalQuestionnaireRpc);
  const draftRpc = useRpc(goalQuestionnaireDraftRpc);
  const toast = useToast();
  const client = useQueryClient();
  const saveDraft = useMutation({ mutationFn: () => draftRpc({ goalId: goal.id, answers }), onError: () => undefined });
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);
  const [submittedKey, setSubmittedKey] = useState<string | null>(null);
  const submitKey = `${goal.id}:${JSON.stringify(answers)}`;
  const update = (questionId: string, patch: Partial<ClarificationAnswer>) => setAnswers((current) => current.map((answer) => answer.questionId === questionId ? { ...answer, ...patch } : answer));
  const answered = answers.filter((answer) => !answer.skipped && (answer.selectedOptionIds.length || answer.customResponse.trim())).length;
  if (!questionnaire) return null;
  return <View style={styles.stack}>
    <View style={styles.banner}>
      <Text style={[styles.title, { color: theme.colors.text }]}>一次回答，整体确认</Text>
      <Text style={[styles.body, { color: theme.colors.muted }]}>所有问题已一次生成。选项包含收益、代价、风险与推荐原因；填写完成后只调用一次 Agent 生成目标理解。已回答 {answered}/{questionnaire.questions.length}。</Text>
    </View>
    {questionnaire.questions.map((question, index) => {
      const answer = answers.find((item) => item.questionId === question.id)!;
      const toggle = (optionId: string) => update(question.id, {
        selectedOptionIds: question.kind === "single" ? [optionId] : answer.selectedOptionIds.includes(optionId) ? answer.selectedOptionIds.filter((id) => id !== optionId) : [...answer.selectedOptionIds, optionId],
        skipped: false,
      });
      return <View key={question.id} style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Text style={[styles.kicker, { color: theme.colors.muted }]}>问题 {index + 1} · {question.required ? "必答" : "可跳过"} · 可逆性 {question.reversibility}</Text>
        <Text style={[styles.title, { color: theme.colors.text }]}>{question.title}</Text>
        <Text style={[styles.body, { color: theme.colors.text }]}>第一性原理：{question.firstPrinciples}</Text>
        <Text style={[styles.body, { color: theme.colors.muted }]}>决策影响：{question.decisionImpact}</Text>
        {question.options.map((option) => {
          const selected = answer.selectedOptionIds.includes(option.id);
          const recommended = question.recommendedOptionId === option.id;
          return <Pressable key={option.id} accessibilityRole={question.kind === "single" ? "radio" : "checkbox"} accessibilityState={{ checked: selected }} onPress={() => toggle(option.id)} style={[styles.option, { borderColor: selected ? theme.colors.accent : theme.colors.border, backgroundColor: selected ? theme.colors.control : "transparent" }]}>
            <View style={styles.optionHead}><Icon name={selected ? "CircleCheck" : "Circle"} size={18} color={selected ? theme.colors.accent : theme.colors.muted} /><Text style={[styles.optionTitle, { color: theme.colors.text }]}>{option.label}</Text>{recommended ? <Text style={[styles.recommended, { color: theme.colors.accent }]}>推荐</Text> : null}</View>
            <Text style={[styles.body, { color: theme.colors.muted }]}>收益：{option.benefits}\n代价：{option.costs}\n风险：{option.risks}</Text>
          </Pressable>;
        })}
        <Text style={[styles.body, { color: theme.colors.text }]}>推荐原因：{question.recommendationReason}</Text>
        <Text style={[styles.label, { color: theme.colors.muted }]}>{question.kind === "text" ? "自定义回答（必填）" : "补充或选择其他方案"}</Text>
        <TextInput value={answer.customResponse} onChangeText={(customResponse) => update(question.id, { customResponse, skipped: false })} multiline placeholder="输入你的答案" placeholderTextColor={theme.colors.muted} accessibilityLabel={`${question.title} custom answer`} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} />
        {!question.required ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: answer.skipped }} onPress={() => update(question.id, { skipped: !answer.skipped })}><Text style={[styles.link, { color: theme.colors.muted }]}>{answer.skipped ? "✓ 已跳过（可取消）" : "跳过此问题"}</Text></Pressable> : null}
      </View>;
    })}
    <Pressable accessibilityRole="button" disabled={submit.isPending || submittedKey === submitKey || !canSubmitQuestionnaire(questionnaire.questions, answers)} onPress={() => { setSubmittedKey(submitKey); submit.mutate(); }} style={[styles.button, { backgroundColor: theme.colors.accent, opacity: submit.isPending || submittedKey === submitKey || !canSubmitQuestionnaire(questionnaire.questions, answers) ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{submit.isPending ? "Agent 正在理解全部答案…" : submittedKey === submitKey ? "已提交，等待目标理解" : "提交全部答案并生成目标理解"}</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={saveDraft.isPending || JSON.stringify(savedAnswers) === JSON.stringify(answers)} onPress={() => saveDraft.mutate(undefined, { onSuccess: () => { setSavedAnswers(answers); setDraftSavedAt(new Date().toLocaleTimeString()); } })}><Text style={[styles.link, { color: theme.colors.muted }]}>{saveDraft.isPending ? "正在保存草稿…" : draftSavedAt ? `草稿已保存 ${draftSavedAt}（不调用 Agent）` : "保存问卷草稿（不调用 Agent）"}</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={submit.isPending} onPress={() => { void client.invalidateQueries({ queryKey: ["goal-agent"] }); }}><Text style={[styles.link, { color: theme.colors.muted }]}>刷新状态</Text></Pressable>
  </View>;
}

export function GoalUnderstandingEditor({ goal, theme, onChanged }: Props) {
  const spec = (goal.spec ?? goal.pendingSpec) as GoalSpec | undefined;
  const contentKey = `${goal.id}:${goal.specRevision}:${goal.specHash ?? ""}:${JSON.stringify(spec)}`;
  const [loadedKey, setLoadedKey] = useState(contentKey);
  const [draft, setDraft] = useState<GoalSpec>(() => spec ? editableSpec(spec) : {
    title: "", problem: "", desiredOutcome: "", nonGoals: [], users: [], constraints: [], acceptanceCriteria: [],
    allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
  });
  const [restatement, setRestatement] = useState(goal.restatement ?? goal.goalUnderstanding?.restatement ?? "");
  const [assumptions, setAssumptions] = useState((goal.assumptions ?? []).join("\n"));
  if (loadedKey !== contentKey) {
    setLoadedKey(contentKey);
    setDraft(spec ? editableSpec(spec) : { title: "", problem: "", desiredOutcome: "", nonGoals: [], users: [], constraints: [], acceptanceCriteria: [], allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [] });
    setRestatement(goal.restatement ?? goal.goalUnderstanding?.restatement ?? "");
    setAssumptions((goal.assumptions ?? []).join("\n"));
  }
  const confirm = useRpc(goalConfirmRpc);
  const action = useRpc(goalActionRpc);
  const toast = useToast();
  const client = useQueryClient();
  const changed = () => { onChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const save = useMutation({
    mutationFn: () => confirm({ goalId: goal.id, spec: draft, restatement: restatement.trim(), assumptions: lines(assumptions) }),
    onSuccess: () => { changed(); toast.show("目标与理解已确认并落盘。", { variant: "success" }); }, onError: (error) => toast.error(String(error)),
  });
  const rework = useMutation({ mutationFn: () => action({ goalId: goal.id, action: "request-changes" }), onSuccess: () => { onChanged(); toast.show("已返回问卷，请修改答案后重新提交。", { variant: "success" }); }, onError: (error) => toast.error(String(error)) });
  const patch = <K extends keyof GoalSpec>(key: K, value: GoalSpec[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const arrayField = (key: "nonGoals" | "constraints" | "allowedPaths" | "forbiddenPaths" | "requiredEvidence" | "manualApprovalTriggers", label: string) => <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{label}（每行一项）</Text><TextInput value={draft[key].join("\n")} onChangeText={(value) => patch(key, lines(value) as never)} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={label} /></View>;
  return <View style={styles.stack}>
    <View style={[styles.banner, { borderColor: theme.colors.warning }]}><Text style={[styles.title, { color: theme.colors.text }]}>确认 Agent 的理解与你的目标一致</Text><Text style={[styles.body, { color: theme.colors.muted }]}>以下内容可直接修改。只有点击确认后才会生成 specHash 并允许实施。</Text></View>
    <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>我的目标理解</Text><TextInput value={restatement} onChangeText={setRestatement} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel="My goal understanding" /></View>
    {([["title", "目标标题"], ["problem", "问题"], ["desiredOutcome", "期望结果"]] as const).map(([key, label]) => <View key={key} style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{label}</Text><TextInput value={draft[key]} onChangeText={(value) => patch(key, value)} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={label} /></View>)}
    <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>关键假设（每行一项）</Text><TextInput value={assumptions} onChangeText={setAssumptions} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel="Key assumptions" /></View>
    <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>验收标准</Text>{draft.acceptanceCriteria.map((criterion, index) => <View key={criterion.id} style={[styles.option, { borderColor: theme.colors.border }]}><TextInput value={criterion.description} onChangeText={(description) => patch("acceptanceCriteria", draft.acceptanceCriteria.map((item, position) => position === index ? { ...item, description } : item))} multiline accessibilityLabel={`Acceptance ${index + 1}`} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} /><Text style={[styles.kicker, { color: theme.colors.muted }]}>{criterion.kind} · {criterion.required ? "必需" : "可选"}</Text><Pressable accessibilityRole="button" onPress={() => patch("acceptanceCriteria", draft.acceptanceCriteria.filter((_item, position) => position !== index))}><Text style={[styles.link, { color: theme.colors.danger }]}>删除此验收标准</Text></Pressable></View>)}<Pressable accessibilityRole="button" onPress={() => patch("acceptanceCriteria", [...draft.acceptanceCriteria, { id: `ac_${Date.now()}`, description: "", kind: "objective_gate", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }])}><Text style={[styles.link, { color: theme.colors.accent }]}>+ 添加验收标准</Text></Pressable></View>
    {arrayField("nonGoals", "非目标")}{arrayField("constraints", "约束")}{arrayField("allowedPaths", "允许修改路径")}{arrayField("forbiddenPaths", "禁止修改路径")}{arrayField("requiredEvidence", "必需证据")}{arrayField("manualApprovalTriggers", "人工审批触发条件")}
    <View style={styles.actions}><Pressable accessibilityRole="button" disabled={save.isPending || !restatement.trim() || !draft.title.trim() || !draft.problem.trim() || !draft.desiredOutcome.trim() || !draft.acceptanceCriteria.length || draft.acceptanceCriteria.some((item) => !item.description.trim())} onPress={() => save.mutate()} style={[styles.button, { backgroundColor: theme.colors.accent, opacity: save.isPending ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{save.isPending ? "正在落盘…" : "确认并开始执行"}</Text></Pressable><Pressable accessibilityRole="button" disabled={rework.isPending} onPress={() => rework.mutate()} style={[styles.secondary, { borderColor: theme.colors.border }]}><Text style={[styles.buttonText, { color: theme.colors.text }]}>理解有误，重新澄清</Text></Pressable></View>
  </View>;
}

const styles = StyleSheet.create({
  stack: { gap: 16 }, card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 12 },
  banner: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 8 },
  title: { fontSize: 17, fontWeight: "600" }, body: { fontSize: 13, lineHeight: 20 },
  kicker: { fontSize: 12 }, label: { fontSize: 12, fontWeight: "600" }, field: { gap: 8 },
  option: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 8 },
  optionHead: { flexDirection: "row", alignItems: "center", gap: 8 }, optionTitle: { flex: 1, fontSize: 14, fontWeight: "600" },
  recommended: { fontSize: 12, fontWeight: "600" }, input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 12, fontSize: 14, minHeight: 48 },
  button: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  secondary: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 13, fontWeight: "600" }, link: { fontSize: 13, paddingVertical: 8 }, actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});

import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { ClarificationAnswer, GoalSpec } from "../shared/model";
import { goalActionRpc, goalConfirmRpc, goalQuestionnaireDraftRpc, goalQuestionnaireRpc } from "../shared/rpc";
import type { GoalRow } from "../shared/snapshot";
import type { GoalAgentTheme } from "./theme";
import { clarificationState } from "./clarification-state";
import { canSubmitQuestionnaire, editableSpec, initialAnswers, lines } from "./goal-alignment";
import { useMessages, type Translate } from "./messages";

type Props = { goal: GoalRow; theme: GoalAgentTheme; onChanged: () => void; onRework?: () => void };

export function GoalAlignment({ goal, theme, onChanged }: Props) {
  const { t, locale } = useMessages();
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
  const [submittedKey, setSubmittedKey] = useState<string | null>(null);
  const clarification = clarificationState(goal);
  // Scoped to the Goal's owning Project; unowned legacy Goals are rejected server-side.
  const owner = goal.workspaceId;
  const submit = useMutation({
    mutationFn: () => owner ? questionnaireRpc({ workspaceId: owner, goalId: goal.id, answers }) : Promise.reject(new Error(t("goals.noProjectOwner"))),
    onSuccess: () => { setSavedAnswers(answers); onChanged(); },
    // A refused submission must be retryable: the button stays disabled only while the answers
    // are on their way to the agent.
    onError: (error) => { setSubmittedKey(null); toast.error(String(error)); },
  });
  const questionnaireRpc = useRpc(goalQuestionnaireRpc);
  const draftRpc = useRpc(goalQuestionnaireDraftRpc);
  const toast = useToast();
  const client = useQueryClient();
  const saveDraft = useMutation({ mutationFn: () => owner ? draftRpc({ workspaceId: owner, goalId: goal.id, answers }) : Promise.reject(new Error(t("goals.noProjectOwner"))), onError: () => undefined });
  const [draftSavedAt, setDraftSavedAt] = useState<Date | null>(null);
  const submitKey = `${goal.id}:${JSON.stringify(answers)}`;
  const locked = goal.status !== "clarifying" || clarification?.phase !== "answering" || submit.isPending || saveDraft.isPending || submittedKey === submitKey;
  const update = (questionId: string, patch: Partial<ClarificationAnswer>) => setAnswers((current) => current.map((answer) => answer.questionId === questionId ? { ...answer, ...patch } : answer));
  const answered = answers.filter((answer) => !answer.skipped && (answer.selectedOptionIds.length || answer.customResponse.trim())).length;
  if (!questionnaire) return null;
  return <View style={styles.stack}>
    {goal.clarificationQuestions.length > 0 ? (
      <View style={styles.banner}>
        <Text style={[styles.title, { color: theme.colors.text }]}>{t("goals.agentQuestions")}</Text>
        {goal.clarificationQuestions.map((question, index) => <Text key={`${index}-${question}`} style={[styles.body, { color: theme.colors.text }]}>{index + 1}. {question}</Text>)}
      </View>
    ) : null}
    <View style={styles.banner}>
      <Text style={[styles.title, { color: theme.colors.text }]}>{t("goals.questionnaireTitle")}</Text>
      <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.questionnaireDescription", { answered, total: questionnaire.questions.length })}</Text>
    </View>
    {questionnaire.questions.map((question, index) => {
      const answer = answers.find((item) => item.questionId === question.id)!;
      const toggle = (optionId: string) => update(question.id, {
        selectedOptionIds: question.kind === "single" ? [optionId] : answer.selectedOptionIds.includes(optionId) ? answer.selectedOptionIds.filter((id) => id !== optionId) : [...answer.selectedOptionIds, optionId],
        skipped: false,
      });
      return <View key={question.id} style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Text style={[styles.kicker, { color: theme.colors.muted }]}>{t("goals.questionMeta", {
          number: index + 1,
          requirement: t(question.required ? "goals.requiredAnswer" : "goals.skippableAnswer"),
          reversibility: t(`goals.reversibility.${question.reversibility}`),
        })}</Text>
        <Text style={[styles.title, { color: theme.colors.text }]}>{question.title}</Text>
        <Text style={[styles.body, { color: theme.colors.text }]}>{t("goals.questionPrinciples", { text: question.firstPrinciples })}</Text>
        <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.questionImpact", { text: question.decisionImpact })}</Text>
        {question.options.map((option) => {
          const selected = answer.selectedOptionIds.includes(option.id);
          const recommended = question.recommendedOptionId === option.id;
          return <Pressable key={option.id} disabled={locked} accessibilityRole={question.kind === "single" ? "radio" : "checkbox"} accessibilityState={{ checked: selected, disabled: locked }} onPress={() => toggle(option.id)} style={[styles.option, { borderColor: selected ? theme.colors.accent : theme.colors.border, backgroundColor: selected ? theme.colors.control : "transparent", opacity: locked ? 0.65 : 1 }]}>
            <View style={styles.optionHead}><Icon name={selected ? "CircleCheck" : "Circle"} size={18} color={selected ? theme.colors.accent : theme.colors.muted} /><Text style={[styles.optionTitle, { color: theme.colors.text }]}>{option.label}</Text>{recommended ? <Text style={[styles.recommended, { color: theme.colors.accent }]}>{t("goals.recommended")}</Text> : null}</View>
            <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.optionTradeoffs", { benefits: option.benefits, costs: option.costs, risks: option.risks })}</Text>
          </Pressable>;
        })}
        <Text style={[styles.body, { color: theme.colors.text }]}>{t("goals.recommendationReason", { text: question.recommendationReason })}</Text>
        <Text style={[styles.label, { color: theme.colors.muted }]}>{t(question.kind === "text" ? "goals.requiredCustomAnswer" : "goals.otherOption")}</Text>
        <TextInput value={answer.customResponse} editable={!locked} onChangeText={(customResponse) => update(question.id, { customResponse, skipped: false })} multiline placeholder={t("goals.answerPlaceholder")} placeholderTextColor={theme.colors.muted} accessibilityLabel={t("goals.customAnswerLabel", { title: question.title })} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border, opacity: locked ? 0.65 : 1 }]} />
        {!question.required ? <Pressable disabled={locked} accessibilityRole="checkbox" accessibilityState={{ checked: answer.skipped, disabled: locked }} onPress={() => update(question.id, { skipped: !answer.skipped })}><Text style={[styles.link, { color: theme.colors.muted }]}>{t(answer.skipped ? "goals.questionSkipped" : "goals.skipQuestion")}</Text></Pressable> : null}
      </View>;
    })}
    <Pressable accessibilityRole="button" disabled={locked || !canSubmitQuestionnaire(questionnaire.questions, answers)} onPress={() => { setSubmittedKey(submitKey); submit.mutate(); }} style={[styles.button, { backgroundColor: theme.colors.accent, opacity: locked || !canSubmitQuestionnaire(questionnaire.questions, answers) ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t(submit.isPending ? "goals.interpretingAnswers" : submittedKey === submitKey ? "goals.answersSubmitted" : "goals.submitAnswers")}</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={locked || saveDraft.isPending || JSON.stringify(savedAnswers) === JSON.stringify(answers)} onPress={() => saveDraft.mutate(undefined, { onSuccess: () => { setSavedAnswers(answers); setDraftSavedAt(new Date()); } })}>
      <Text style={[styles.link, { color: theme.colors.muted }]}>{saveDraft.isPending ? t("goals.savingDraft") : draftSavedAt ? t("goals.draftSaved", { time: draftSavedAt.toLocaleTimeString(locale) }) : t("goals.saveDraft")}</Text>
    </Pressable>
    <Pressable accessibilityRole="button" disabled={submit.isPending} onPress={() => { void client.invalidateQueries({ queryKey: ["goal-agent"] }); }}><Text style={[styles.link, { color: theme.colors.muted }]}>{t("goals.refreshStatus")}</Text></Pressable>
  </View>;
}

export function GoalUnderstandingEditor({ goal, theme, onChanged, onRework }: Props) {
  const { t } = useMessages();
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
  // Scoped to the Goal's owning Workspace; unowned legacy Goals are rejected server-side.
  const owner = goal.workspaceId;
  const save = useMutation({
    mutationFn: () => owner ? confirm({ workspaceId: owner, goalId: goal.id, spec: draft, restatement: restatement.trim(), assumptions: lines(assumptions) }) : Promise.reject(new Error(t("goals.noProjectOwner"))),
    onSuccess: () => { changed(); toast.show(t("goals.understandingConfirmed"), { variant: "success" }); }, onError: (error) => toast.error(String(error)),
  });
  const rework = useMutation({ mutationFn: () => owner ? action({ workspaceId: owner, goalId: goal.id, action: "request-changes" }) : Promise.reject(new Error(t("goals.noProjectOwner"))), onSuccess: () => { onChanged(); onRework?.(); toast.show(t("goals.returnedToQuestionnaire"), { variant: "success" }); }, onError: (error) => toast.error(String(error)) });
  const patch = <K extends keyof GoalSpec>(key: K, value: GoalSpec[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const arrayField = (key: "nonGoals" | "constraints" | "allowedPaths" | "forbiddenPaths" | "requiredEvidence" | "manualApprovalTriggers") => {
    const label = t("goals.onePerLine", { label: t(`goals.${key}`) });
    return <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{label}</Text><TextInput value={draft[key].join("\n")} onChangeText={(value) => patch(key, lines(value) as never)} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={label} /></View>;
  };
  return <View style={styles.stack}>
    <View style={[styles.banner, { borderColor: theme.colors.warning }]}>
      <Text style={[styles.title, { color: theme.colors.text }]}>{t("goals.confirmUnderstandingTitle")}</Text>
      <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.confirmUnderstandingDescription")}</Text>
    </View>
    <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.myUnderstanding")}</Text><TextInput value={restatement} onChangeText={setRestatement} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={t("goals.myUnderstanding")} /></View>
    {(["title", "problem", "desiredOutcome"] as const).map((key) => {
      const label = t(`goals.${key}`);
      return <View key={key} style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{label}</Text><TextInput value={draft[key]} onChangeText={(value) => patch(key, value)} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={label} /></View>;
    })}
    <View style={styles.field}><Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.onePerLine", { label: t("goals.keyAssumptions") })}</Text><TextInput value={assumptions} onChangeText={setAssumptions} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} accessibilityLabel={t("goals.onePerLine", { label: t("goals.keyAssumptions") })} /></View>
    <View style={styles.field}>
      <Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.acceptanceCriteria")}</Text>
      {draft.acceptanceCriteria.map((criterion, index) => <View key={criterion.id} style={[styles.option, { borderColor: theme.colors.border }]}>
        <TextInput value={criterion.description} onChangeText={(description) => patch("acceptanceCriteria", draft.acceptanceCriteria.map((item, position) => position === index ? { ...item, description } : item))} multiline accessibilityLabel={t("goals.acceptanceCriterion", { number: index + 1 })} style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} />
        <Text style={[styles.kicker, { color: theme.colors.muted }]}>{criterionKindLabel(criterion.kind, t)} · {t(criterion.required ? "goals.required" : "goals.optional")}</Text>
        <Pressable accessibilityRole="button" onPress={() => patch("acceptanceCriteria", draft.acceptanceCriteria.filter((_item, position) => position !== index))}><Text style={[styles.link, { color: theme.colors.danger }]}>{t("goals.removeCriterion")}</Text></Pressable>
      </View>)}
      <Pressable accessibilityRole="button" onPress={() => patch("acceptanceCriteria", [...draft.acceptanceCriteria, { id: `ac_${Date.now()}`, description: "", kind: "objective_gate", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }])}><Text style={[styles.link, { color: theme.colors.accent }]}>{t("goals.addCriterion")}</Text></Pressable>
    </View>
    {arrayField("nonGoals")}{arrayField("constraints")}{arrayField("allowedPaths")}{arrayField("forbiddenPaths")}{arrayField("requiredEvidence")}{arrayField("manualApprovalTriggers")}
    <View style={styles.actions}><Pressable accessibilityRole="button" disabled={save.isPending || !restatement.trim() || !draft.title.trim() || !draft.problem.trim() || !draft.desiredOutcome.trim() || !draft.acceptanceCriteria.length || draft.acceptanceCriteria.some((item) => !item.description.trim())} onPress={() => save.mutate()} style={[styles.button, { backgroundColor: theme.colors.accent, opacity: save.isPending ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t(save.isPending ? "goals.savingUnderstanding" : "goals.confirmAndStart")}</Text></Pressable><Pressable accessibilityRole="button" disabled={rework.isPending} onPress={() => rework.mutate()} style={[styles.secondary, { borderColor: theme.colors.border }]}><Text style={[styles.buttonText, { color: theme.colors.text }]}>{t("goals.clarifyAgain")}</Text></Pressable></View>
  </View>;
}

function criterionKindLabel(kind: string, t: Translate): string {
  switch (kind) {
    case "objective_gate":
    case "red":
    case "break":
    case "independent_review":
    case "real_use":
    case "llm_review":
      return t(`goals.criterionKind.${kind}`);
    default:
      return kind;
  }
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

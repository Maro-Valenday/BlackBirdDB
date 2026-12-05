import type { RecordKind } from "../core/records.ts";
import type { MemoryClassification, MemoryEvent } from "./contracts.ts";

export interface ClassificationResult {
  classification: MemoryClassification;
  kind: RecordKind;
  title: string;
  claim: string;
  disposition: "KEEP" | "MERGE" | "REJECT" | "REVIEW";
  reason: string;
}

const LIMIT = 6000;

function clean(value: string): string { return value.trim().replace(/\s+/gu, " ").slice(0, LIMIT); }

export function classifyMemoryEvent(event: MemoryEvent): ClassificationResult {
  const text = clean(event.text ?? "");
  const lower = text.toLocaleLowerCase();
  if (text.length < 10 || /^(hi|hello|thanks|ok|okay|привет|спасибо)$/iu.test(text)) {
    return { classification: "noise", kind: "fact", title: "Transient observation", claim: text, disposition: "REJECT", reason: "short_or_social_message" };
  }
  const explicitRememberSignal = /(?:^|[^\p{L}\p{N}_])(remember|save|memorize|запомни|сохрани|помни)(?=$|[^\p{L}\p{N}_])/iu;
  if (event.explicitRemember === true || explicitRememberSignal.test(text)) {
    return { classification: "explicit_remember", kind: event.kind ?? "fact", title: clean(event.title ?? "Remembered knowledge"), claim: text, disposition: "KEEP", reason: "explicit_remember_request" };
  }
  if (/(prefer|preference|always use|never use|предпочита|всегда используй|никогда не используй)/iu.test(lower)) {
    return { classification: "preference", kind: "constraint", title: clean(event.title ?? "User preference"), claim: text, disposition: "KEEP", reason: "preference_signal" };
  }
  if (/(decided|decision|architecture|design|решили|решение|архитектур)/iu.test(lower)) {
    return { classification: "architecture_decision", kind: "decision", title: clean(event.title ?? "Architecture decision"), claim: text, disposition: "KEEP", reason: "decision_signal" };
  }
  if (/(experiment|tested|test result|benchmark|эксперимент|провер|результат тест)/iu.test(lower)) {
    return { classification: "experiment_result", kind: event.kind ?? "fact", title: clean(event.title ?? "Experiment result"), claim: text, disposition: event.evidence ? "KEEP" : "REVIEW", reason: event.evidence ? "evidence_backed_result" : "result_without_evidence" };
  }
  if (/(todo|unfinished|pending|blocked|незаверш|осталось|заблокир)/iu.test(lower)) {
    return { classification: "unfinished_task", kind: "snapshot", title: clean(event.title ?? "Unfinished task"), claim: text, disposition: "KEEP", reason: "unfinished_work_signal" };
  }
  if (event.evidence === undefined && /(maybe|might|assume|probably|предполож|возможно|кажется)/iu.test(lower)) {
    return { classification: "unverified", kind: event.kind ?? "fact", title: clean(event.title ?? "Unverified observation"), claim: text, disposition: "REVIEW", reason: "uncertainty_without_evidence" };
  }
  if (event.evidence !== undefined || event.source === "test" || event.source === "tool" || event.source === "file") {
    return { classification: "technical_fact", kind: event.kind ?? "fact", title: clean(event.title ?? "Technical fact"), claim: text, disposition: "KEEP", reason: "technical_source" };
  }
  return { classification: "temporary_observation", kind: event.kind ?? "fact", title: clean(event.title ?? "Temporary observation"), claim: text, disposition: "REVIEW", reason: "no_durable_signal" };
}

export class MemoryClassifier {
  classify(event: MemoryEvent): ClassificationResult { return classifyMemoryEvent(event); }
}

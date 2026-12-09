import type { JsonValue } from "./engines/contract.js";
import type { ReviewVerdict } from "./review-policy.js";
import type { ReviewOverviewV1 } from "./review-validation.js";

export type OutputLanguage = "en" | "ru";
export type VisualStyle = "plain" | "restrained" | "expressive";

export interface ReviewSections {
  readonly status: boolean;
  readonly context: boolean;
  readonly delta: boolean;
}

export interface ReviewDeltaFinding {
  readonly title: string;
  readonly location: string;
  readonly commentUrl?: string;
  readonly reason?: string;
}

export interface ReviewDelta {
  readonly fixed: readonly ReviewDeltaFinding[];
  readonly withdrawn: readonly ReviewDeltaFinding[];
  readonly notExamined: readonly ReviewDeltaFinding[];
  readonly open: readonly ReviewDeltaFinding[];
  readonly openNew: readonly ReviewDeltaFinding[];
  readonly previouslyMissed: readonly ReviewDeltaFinding[];
}

interface ReviewPresentationInput {
  readonly verdict: ReviewVerdict;
  readonly overview: ReviewOverviewV1;
  readonly summary?: string;
  readonly candidateCounts?: {
    readonly total: number;
    readonly displayed: number;
    readonly inline?: number;
    readonly nonInline?: number;
    readonly informational?: number;
  };
  readonly covered: string;
  readonly iteration?: number;
  readonly local?: boolean;
  readonly agent?: { readonly provider: string; readonly model: string; readonly effort: string };
  readonly passes?: number;
  readonly read: readonly string[];
  readonly readBaseUrl?: string;
  readonly fileBaseUrl?: string;
  readonly spec: string | null;
  readonly specSource?: "linked" | "mentioned";
  readonly obligationCounts?: { readonly total: number; readonly satisfied: number };
  readonly humanReviewNeeds?: readonly { readonly area: string; readonly reason: string }[];
  readonly primaryObservations?: readonly string[];
  readonly observations: readonly string[];
  readonly suppressedComments?: readonly {
    readonly title: string;
    readonly body: string;
    readonly suggestion?: string;
    readonly location: string;
    readonly reason: string;
  }[];
  readonly language: OutputLanguage;
  readonly visualStyle: VisualStyle;
  readonly degraded: boolean;
  readonly marker: string;
  readonly template?: string;
  readonly sections?: ReviewSections;
  readonly delta?: ReviewDelta;
}

const labels = {
  en: {
    verdict: "Verdict",
    candidates: "Candidates",
    covered: "Covered",
    coverage: "Navigation",
    agent: "Agent",
    read: "Read",
    spec: "Spec",
    specMentioned: "mentioned",
    specMentionedMany: "mentioned",
    reviewerNotes: "Reviewer notes",
    humanReviewNeeds: "Needs a person",
    reviewerNotesSatisfied: "satisfied",
    observations: "Observations",
    overview: "Pull request overview",
    mainChanges: "Main changes",
    fileMap: "Show a summary per file",
    additionalComments: "Additional comments",
    suppressedComments: "Suppressed comments",
    suppressionReason: "Reason",
    location: "Location",
    suggestion: "Suggestion",
    reviewConclusion: "Review conclusion",
    iteration: "Round",
    iterationOrdinal: (value: number) => `#${String(value)} on this pull request`,
    multiPass: "Mode",
    multiPassNote: (count: number) =>
      `multi-pass review — findings merged mechanically from ${count === 1 ? "1 independent pass" : `${String(count)} independent passes`} of the same change`,
    findings: "Findings",
    delta: "What changed since the previous run",
    deltaClosed: "Closed since the previous run",
    deltaClosedCount: "Closed",
    deltaOpen: "Open",
    deltaPreviouslyMissed: "Previously missed",
    deltaFixed: "fixed",
    deltaWithdrawn: "withdrawn by the model",
    deltaNotExamined: "not examined in this run",
    deltaNew: "new",
    coverageAndBasis: "Review basis",
    feedback:
      "Finding feedback: react to an inline comment with 👍 if useful, 👎 for a false positive, or 😕 if unclear.",
    none: "none",
    verdicts: {
      CLEAN: "✅ Everything looks good",
      NO_BLOCKERS: "✅ No blockers",
      CHANGES_REQUIRED: "⛔ Changes required",
      CHANGES_SUGGESTED: "💬 Suggestions",
      INSUFFICIENT_EVIDENCE: "⚠️ Insufficient evidence",
    },
  },
  ru: {
    verdict: "Вердикт",
    candidates: "Кандидаты",
    covered: "Проверено",
    coverage: "Навигация",
    agent: "Агент",
    read: "Прочитано",
    spec: "Спека",
    specMentioned: "упомянута",
    specMentionedMany: "упомянуты",
    reviewerNotes: "Замечания ревьюера",
    humanReviewNeeds: "Нужно решение человека",
    reviewerNotesSatisfied: "закрыто",
    iteration: "Прогон",
    iterationOrdinal: (value: number) => `${String(value)}-й по этому PR`,
    multiPass: "Режим",
    multiPassNote: (count: number) =>
      `многопроходное ревью — находки объединены механически из ${count === 1 ? "одного независимого прохода" : `${String(count)} независимых проходов`} по одному изменению`,
    observations: "Наблюдения",
    overview: "Обзор Pull Request",
    mainChanges: "Основные изменения",
    fileMap: "Изменения по файлам",
    additionalComments: "Дополнительные замечания",
    suppressedComments: "Подавленные замечания",
    suppressionReason: "Причина",
    location: "Место",
    suggestion: "Предложение",
    reviewConclusion: "Вывод Review",
    findings: "Замечания",
    delta: "Что изменилось с прошлого прогона",
    deltaClosed: "Закрыто с прошлого прогона",
    deltaClosedCount: "Закрыто",
    deltaOpen: "Открыто",
    deltaPreviouslyMissed: "Не замечено раньше",
    deltaFixed: "исправлено",
    deltaWithdrawn: "снято моделью",
    deltaNotExamined: "не проверялось в этом прогоне",
    deltaNew: "новая",
    coverageAndBasis: "Основания Review",
    feedback:
      "Обратная связь по замечаниям: поставьте 👍 под полезным inline-комментарием, 👎 под ложным срабатыванием или 😕 под непонятным.",
    none: "нет",
    verdicts: {
      CLEAN: "✅ Всё хорошо",
      NO_BLOCKERS: "✅ Блокеров нет",
      CHANGES_REQUIRED: "⛔ Нужны изменения",
      CHANGES_SUGGESTED: "💬 Есть замечания",
      INSUFFICIENT_EVIDENCE: "⚠️ Недостаточно данных",
    },
  },
} as const;

const allowedPlaceholders = new Set([
  "verdict",
  "candidate_counts",
  "covered",
  "read",
  "spec",
  "observations",
  "human_review_needs",
  "grom_marker",
]);

export function reviewConclusionLabel(verdict: ReviewVerdict, language: OutputLanguage): string {
  return labels[language].verdicts[verdict];
}

function plainText(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f ||
        code === 0x7f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? " "
        : character;
    })
    .join("")
    .trim();
}

function htmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b");
}

function escapeText(value: string): string {
  return htmlText(plainText(value));
}

function escapeProse(value: string): string {
  return value
    .split("\n")
    .map((line) => escapeText(line))
    .join("\n");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function markdownText(value: string): string {
  return escapeMarkdown(escapeText(value));
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_{}[\]()#+.!|>-])/gu, "\\$1");
}

// Markdown and HTML are not rendered inside a code span, so code from the model's title is passed through as-is.
export function findingTitleMarkdown(value: string): string {
  const text = plainText(value);
  const parts: string[] = [];
  let rest = 0;
  for (const span of text.matchAll(/(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)/gu)) {
    parts.push(escapeMarkdown(htmlText(text.slice(rest, span.index))), span[0]);
    rest = span.index + span[0].length;
  }
  parts.push(escapeMarkdown(htmlText(text.slice(rest))));
  return parts.join("");
}

function publicMarkdownUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username !== "" || url.password !== "") {
      return undefined;
    }
    return url.href.replaceAll("(", "%28").replaceAll(")", "%29");
  } catch {
    return undefined;
  }
}

export function renderWebSourcesSpoiler(input: {
  readonly toolTrace: readonly JsonValue[];
  readonly language: OutputLanguage;
  readonly evidenceRefs?: readonly string[];
}): string | undefined {
  const rows: string[] = [];
  const evidenceRefs = new Set(input.evidenceRefs ?? []);
  for (const entryValue of input.toolTrace) {
    const entry = record(entryValue);
    const observation = record(entry?.observation);
    const web = record(observation?.web);
    if (entry?.success !== true) {
      if (web?.kind === "search") {
        if (typeof web.query !== "string") continue;
        rows.push(
          input.language === "ru"
            ? `- Искала: ${markdownText(web.query)}. Результат: вызов завершился ошибкой.`
            : `- Searched: ${markdownText(web.query)}. Result: the call failed.`,
        );
        continue;
      }
      if (web?.kind === "open" && typeof web.url === "string") {
        const requestedUrl = publicMarkdownUrl(web.url);
        if (requestedUrl === undefined) continue;
        rows.push(
          input.language === "ru"
            ? `- Открывала: [${markdownText(web.url)}](${requestedUrl}). Результат: вызов завершился ошибкой.`
            : `- Opened: [${markdownText(web.url)}](${requestedUrl}). Result: the call failed.`,
        );
        continue;
      }
      if (entry?.tool === "web_search" || entry?.tool === "web_open") {
        rows.push(
          input.language === "ru"
            ? `- ${markdownText(String(entry.tool))}: вызов отклонён до формирования безопасной metadata.`
            : `- ${markdownText(String(entry.tool))}: the call was rejected before safe metadata was available.`,
        );
      }
      continue;
    }
    if (observation === undefined || web === undefined) continue;
    const evidenceId = observation.evidenceId;
    if (typeof evidenceId !== "string" || evidenceId.length === 0) continue;
    if (web.kind === "search") {
      if (typeof web.query !== "string") continue;
      const status = typeof web.status === "string" ? `; status ${markdownText(web.status)}` : "";
      rows.push(
        input.language === "ru"
          ? `- Искала: ${markdownText(web.query)}${status}.`
          : `- Searched: ${markdownText(web.query)}${status}.`,
      );
      continue;
    }
    if (web.kind !== "open" || typeof web.url !== "string") {
      continue;
    }
    const rawFinalUrl = typeof web.finalUrl === "string" ? web.finalUrl : web.url;
    const requestedUrl = publicMarkdownUrl(web.url);
    const finalUrl = publicMarkdownUrl(rawFinalUrl);
    if (requestedUrl === undefined || finalUrl === undefined) continue;
    const matchedEvidenceId = evidenceRefs.has(evidenceId)
      ? evidenceId
      : evidenceRefs.has(rawFinalUrl)
        ? rawFinalUrl
        : undefined;
    const title = typeof web.title === "string" ? web.title : finalUrl;
    const opened =
      requestedUrl === finalUrl
        ? `[${markdownText(title)}](${finalUrl})`
        : input.language === "ru"
          ? `запрошено [${markdownText(web.url)}](${requestedUrl}), получено [${markdownText(title)}](${finalUrl})`
          : `requested [${markdownText(web.url)}](${requestedUrl}), received [${markdownText(title)}](${finalUrl})`;
    const pageQuery =
      typeof web.query === "string"
        ? input.language === "ru"
          ? `; искала на странице ${markdownText(web.query)}`
          : `; searched in page for ${markdownText(web.query)}`
        : "";
    const status = typeof web.status === "string" ? `; status ${markdownText(web.status)}` : "";
    rows.push(
      input.language === "ru"
        ? `- Открыла: ${opened}${pageQuery}${status}; ${matchedEvidenceId === undefined ? "просмотрено, но не использовано в выводе" : `использовано как evidence \`${escapeText(matchedEvidenceId).replaceAll("`", "\\`")}\``}.`
        : `- Opened: ${opened}${pageQuery}${status}; ${matchedEvidenceId === undefined ? "viewed but not used in the result" : `used as evidence \`${escapeText(matchedEvidenceId).replaceAll("`", "\\`")}\``}.`,
    );
  }
  if (rows.length === 0) return undefined;
  return [
    "<details>",
    `<summary>${input.language === "ru" ? "Внешние источники" : "External sources"}</summary>`,
    "",
    ...rows,
    "",
    "</details>",
  ].join("\n");
}

export function renderReviewPresentation(input: ReviewPresentationInput): string {
  if (
    input.iteration !== undefined &&
    (!Number.isSafeInteger(input.iteration) || input.iteration < 1)
  ) {
    throw new Error("review iteration is invalid");
  }
  if (
    input.candidateCounts !== undefined &&
    (!Number.isSafeInteger(input.candidateCounts.total) ||
      !Number.isSafeInteger(input.candidateCounts.displayed) ||
      input.candidateCounts.total < 0 ||
      input.candidateCounts.displayed < 0 ||
      input.candidateCounts.displayed > input.candidateCounts.total ||
      [
        input.candidateCounts.inline,
        input.candidateCounts.nonInline,
        input.candidateCounts.informational,
      ].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)))
  ) {
    throw new Error("review candidate counts are invalid");
  }
  const primaryObservations = input.primaryObservations ?? [];
  const humanReviewNeeds = input.humanReviewNeeds ?? [];
  const suppressedComments = input.suppressedComments ?? [];
  const locale = labels[input.language];
  const conclusionLabel = reviewConclusionLabel(input.verdict, input.language);
  const candidateCounts =
    input.candidateCounts === undefined
      ? ""
      : input.language === "ru"
        ? `${String(input.candidateCounts.total)} всего, показано ${String(input.candidateCounts.displayed)}`
        : `${String(input.candidateCounts.total)} total, ${String(input.candidateCounts.displayed)} displayed`;
  const values = {
    verdict: conclusionLabel,
    candidate_counts: candidateCounts,
    covered: escapeText(input.covered),
    read: input.read.length > 0 ? input.read.map(escapeText).join(", ") : locale.none,
    spec:
      input.spec === null
        ? locale.none
        : `${escapeText(input.spec)}${
            input.specSource === "mentioned"
              ? ` (${input.spec.includes(",") ? locale.specMentionedMany : locale.specMentioned})`
              : ""
          }`,
    observations:
      primaryObservations.length + input.observations.length === 0
        ? ""
        : [...primaryObservations, ...input.observations]
            .map((value) => `- ${escapeText(value)}`)
            .join("\n"),
    human_review_needs: humanReviewNeeds
      .map(({ area, reason }) => `- ${escapeText(area)} — ${escapeText(reason)}`)
      .join("\n"),
    grom_marker: input.marker,
  };
  const folded = (summary: string, rows: readonly string[]) =>
    rows.length === 0
      ? []
      : [
          "",
          "<details>",
          `<summary>${summary} (${String(rows.length)})</summary>`,
          "",
          ...rows,
          "",
          "</details>",
        ];
  const overview = [
    `### ${locale.overview}`,
    "",
    escapeText(input.overview.purpose),
    ...folded(
      locale.mainChanges,
      input.overview.changes.map((change) => `- ${escapeText(change)}`),
    ),
  ];
  const fileMap =
    input.overview.files.length === 0
      ? []
      : [
          "<details>",
          `<summary>${locale.fileMap} (${String(input.overview.files.length)})</summary>`,
          "",
          ...input.overview.files.map(({ path, role }) => {
            const label = `\`${escapeText(path)}\``;
            const file =
              input.fileBaseUrl === undefined
                ? label
                : `[${label}](${input.fileBaseUrl}/${path.split("/").map(encodeURIComponent).join("/")})`;
            return `- ${file} — ${escapeText(role)}`;
          }),
          "",
          "</details>",
        ];
  const suppressed =
    suppressedComments.length === 0
      ? []
      : [
          "<details>",
          `<summary>${locale.suppressedComments} (${String(suppressedComments.length)})</summary>`,
          "",
          ...suppressedComments.flatMap(({ title, body, suggestion, location, reason }) => [
            `#### ${escapeText(title)}`,
            "",
            `**${locale.suppressionReason}:** ${escapeText(reason)}`,
            `**${locale.location}:** ${escapeText(location)}`,
            "",
            escapeProse(body),
            ...(suggestion === undefined
              ? []
              : ["", `**${locale.suggestion}:** ${escapeProse(suggestion)}`]),
            "",
          ]),
          "",
          "</details>",
        ];
  // Multi-pass mode must be visible in the review itself so readers know findings were merged
  // mechanically across independent passes (reporting surviving passes, not configured passes).
  const passes = input.passes;
  const multiPassNote =
    passes === undefined ? [] : [`> **${locale.multiPass}:** ${locale.multiPassNote(passes)}`, ""];
  // Every review shows its round even when the repository supplies a custom template.
  const iterationNote = [];
  if (input.iteration !== undefined) {
    const ordinal = input.local
      ? `#${String(input.iteration)}`
      : locale.iterationOrdinal(input.iteration);
    iterationNote.push(`> **${locale.iteration}:** ${ordinal}`, "");
  }
  const sections = input.sections ?? { status: true, context: true, delta: true };
  const deltaRow = (
    { title, location, commentUrl, reason }: ReviewDeltaFinding,
    note?: string,
  ): string => {
    const label = findingTitleMarkdown(title);
    const head = commentUrl === undefined ? label : `[${label}](${commentUrl})`;
    const marked = note === undefined ? "" : ` — ${note}`;
    const tail = reason === undefined || reason.length === 0 ? "" : `. ${escapeText(reason)}`;
    return `- ${head} — ${escapeText(location)}${marked}${tail}`;
  };
  const deltaBlock = (heading: string, rows: readonly string[]) => [
    "",
    `**${heading}:**`,
    ...(rows.length === 0 ? [`- ${locale.none}`] : rows),
  ];
  const delta = input.delta;
  // The delta sits outside the template for the same reason as the run number: the fate of a prior
  // finding is part of the review contract, not formatting. Only the section's own flag disables it.
  const deltaSection = (() => {
    if (delta === undefined || !sections.delta) return [];
    const closed = [
      ...delta.fixed.map((entry) => deltaRow(entry, locale.deltaFixed)),
      ...delta.withdrawn.map((entry) => deltaRow(entry, locale.deltaWithdrawn)),
      ...delta.notExamined.map((entry) => deltaRow(entry, locale.deltaNotExamined)),
    ];
    const open = [
      ...delta.open.map((entry) => deltaRow(entry)),
      ...delta.openNew.map((entry) => deltaRow(entry, locale.deltaNew)),
    ];
    const missed = delta.previouslyMissed.map((entry) => deltaRow(entry));
    return [
      "",
      `### ${locale.delta}`,
      "",
      `${locale.deltaClosedCount} ${String(closed.length)} · ${locale.deltaOpen} ${String(open.length)} · ${locale.deltaPreviouslyMissed} ${String(missed.length)}`,
      ...deltaBlock(locale.deltaOpen, open),
      ...deltaBlock(locale.deltaPreviouslyMissed, missed),
      ...folded(locale.deltaClosed, closed),
    ];
  })();
  let body: string;
  if (input.template !== undefined) {
    const placeholders = [...input.template.matchAll(/{{\s*([a-z_]+)\s*}}/g)].map(
      (match) => match[1] ?? "",
    );
    if (placeholders.some((name) => !allowedPlaceholders.has(name))) {
      throw new Error("template contains an unknown placeholder");
    }
    if (!placeholders.includes("grom_marker")) {
      throw new Error("template must contain the GROM marker placeholder");
    }
    const templated = input.template.replace(
      /{{\s*([a-z_]+)\s*}}/g,
      (_match, name: keyof typeof values) => values[name],
    );
    body = [
      ...iterationNote,
      ...multiPassNote,
      ...overview,
      ...deltaSection,
      "",
      templated,
      ...fileMap,
      ...suppressed,
    ].join("\n");
  } else {
    const counts = input.candidateCounts;
    const inline = counts?.inline ?? 0;
    const nonInline = counts?.nonInline ?? 0;
    const informational =
      counts?.informational ?? Math.max(0, (counts?.displayed ?? 0) - inline - nonInline);
    const additionalLabel =
      input.language !== "ru"
        ? "additional"
        : informational % 10 === 1 && informational % 100 !== 11
          ? "дополнительное"
          : "дополнительных";
    const countText =
      counts === undefined
        ? undefined
        : input.language === "ru"
          ? `${String(inline)} inline · ${String(nonInline)} без diff-anchor · ${String(informational)} ${additionalLabel}`
          : `${String(inline)} inline · ${String(nonInline)} without diff anchor · ${String(informational)} ${additionalLabel}`;
    const main = [
      `## ${conclusionLabel}`,
      "",
      ...iterationNote,
      ...multiPassNote,
      ...overview,
      ...deltaSection,
      ...(sections.context
        ? [
            "",
            `**${locale.covered}:** ${values.covered}${countText === undefined ? "" : ` · ${countText}`}`,
          ]
        : countText === undefined
          ? []
          : ["", `**${locale.findings}:** ${countText}`]),
      `**${locale.spec}:** ${values.spec}`,
      ...(input.obligationCounts === undefined
        ? []
        : [
            `**${locale.reviewerNotes}:** ${String(input.obligationCounts.total)}, ${locale.reviewerNotesSatisfied} ${String(input.obligationCounts.satisfied)}`,
          ]),
      ...(primaryObservations.length === 0
        ? []
        : ["", ...primaryObservations.map((value) => `- ${escapeText(value)}`)]),
      ...(humanReviewNeeds.length === 0
        ? []
        : [
            "",
            `**${locale.humanReviewNeeds}:**`,
            ...humanReviewNeeds.map(
              ({ area, reason }) => `- ${escapeText(area)} — ${escapeText(reason)}`,
            ),
          ]),
    ];
    const readList =
      input.readBaseUrl === undefined || input.read.length === 0
        ? [`**${locale.read}:** ${values.read}`]
        : [
            `**${locale.read}:**`,
            ...input.read.map(
              (path) =>
                `- [${escapeText(path)}](${input.readBaseUrl ?? ""}/${path.split("/").map(encodeURIComponent).join("/")})`,
            ),
          ];
    const additionalComments =
      input.observations.length === 0
        ? []
        : [
            "<details>",
            `<summary>${locale.additionalComments} (${String(input.observations.length)})</summary>`,
            "",
            ...input.observations.map((value) => `- ${escapeText(value)}`),
            "",
            "</details>",
          ];
    const details = [
      ...(input.agent === undefined
        ? []
        : [
            `**${locale.agent}:** ${input.agent.provider} · ${input.agent.model} · ${input.agent.effort}`,
            "",
          ]),
      `**${locale.reviewConclusion}:** ${escapeText(input.summary ?? conclusionLabel)}`,
      ...(sections.context ? ["", ...readList] : []),
      ...(input.visualStyle === "expressive" ? ["", locale.feedback] : []),
    ];
    body = [
      ...main,
      ...(fileMap.length === 0 ? [] : ["", ...fileMap]),
      ...(additionalComments.length === 0 ? [] : ["", ...additionalComments]),
      ...(suppressed.length === 0 ? [] : ["", ...suppressed]),
      ...(!sections.context &&
      !sections.status &&
      input.summary === undefined &&
      input.agent === undefined
        ? []
        : [
            "",
            "<details>",
            `<summary>${locale.coverageAndBasis}</summary>`,
            "",
            ...details,
            "",
            "</details>",
          ]),
      "",
      values.grom_marker,
    ].join("\n");
  }
  if (
    input.visualStyle === "plain" &&
    /\p{Emoji_Presentation}/u.test(body.replace(input.marker, "").replaceAll(conclusionLabel, ""))
  ) {
    throw new Error("plain output contains emoji");
  }
  return body;
}

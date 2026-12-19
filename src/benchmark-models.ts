/*
  Порівняння локальних моделей LM Studio на задачі розбору назв аудіофайлів.

  Запуск:
    npx tsx src/benchmark-models.ts
    npx tsx src/benchmark-models.ts --models qwen3.8-4b-distill,gpt-oss-20b --modes nothink,nothink-b10

  Режими:
    as-is        — як у organize-with-ai.ts зараз: міркування увімкнені, 1 файл на запит
    nothink      — міркування вимкнені/мінімальні, 1 файл на запит
    nothink-b10  — те саме, 10 файлів в одному запиті
    schema       — nothink + JSON Schema (response_format), 1 файл на запит
    schema-b10   — те саме, 10 файлів в одному запиті

  Моделі завантажуються через `lms load` з --parallel 1 (критично для 4 ГБ VRAM).
  Аудіофайли не читаються і не змінюються — використовується лише датасет.
*/
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";

const API_URL = "http://127.0.0.1:1234/v1/chat/completions";
const DATASET = "benchmark/filename-dataset.json";
const REPORT = "benchmark/model-comparison.json";
const REQUEST_TIMEOUT_MS = 240_000;

type ModelConfig = {
  id: string;
  loadArgs: string[];
  // Параметри запиту, що вимикають або мінімізують міркування.
  fastParams: Record<string, unknown>;
};

const MODELS: ModelConfig[] = [
  {
    id: "qwen3.8-4b-distill",
    loadArgs: ["--gpu", "max"],
    fastParams: { reasoning_effort: "none" },
  },
  {
    id: "qwen-3-8b-instruct",
    loadArgs: [],
    fastParams: { reasoning_effort: "none" },
  },
  {
    id: "google/gemma-4-12b-qat",
    loadArgs: [],
    fastParams: { reasoning_effort: "none" },
  },
  {
    id: "openai/gpt-oss-20b",
    loadArgs: [],
    fastParams: { reasoning_effort: "low" },
  },
];

type Mode = "as-is" | "nothink" | "nothink-b10" | "schema" | "schema-b10";
const ALL_MODES: Mode[] = ["nothink", "nothink-b10", "schema", "schema-b10", "as-is"];

type TestCase = {
  filename: string;
  author: string | string[];
  title: string | string[];
  part: number;
};

type Item = {
  id: number;
  author: string | null;
  title: string | null;
  part: number;
  confidence: number;
};

// Той самий системний промпт, що й в organize-with-ai.ts.
const SYSTEM_PROMPT = `
Ти спеціаліст із визначення авторів та назв аудіокниг.

Тобі передають масив назв аудіофайлів.
Для кожного файлу визнач автора, назву книги та номер частини.

Поверни виключно JSON такого формату:

{
  "items": [
    {
      "id": 0,
      "author": "Автор",
      "title": "Назва книги",
      "part": 1,
      "confidence": 0.95
    }
  ]
}

Правила:
- Зберігай id кожного файлу без змін.
- Автор може бути на початку, посередині або в кінці назви.
- Ігноруй службові слова: аудіокнига, audiobook, українською,
  mp3, m4a та подібні.
- Розпізнавай частина, част., розділ, глава, part, chapter.
- Римські номери перетворюй на арабські.
- Якщо номер частини відсутній, використовуй 1.
- Не включай номер частини до назви книги.
- Не вигадуй автора або назву.
- Якщо не можеш визначити автора або назву,
  повертай null для відповідного поля.
- confidence — число від 0 до 1.
- Поверни результат для кожного id.
- Не об'єднуй різні книги.
- Автора завжди записуй у форматі "Ім'я Прізвище", навіть якщо в назві
  файлу спочатку йде прізвище: "Шевчук Валерій" → "Валерій Шевчук",
  "Мопассан_Гі_де" → "Гі де Мопассан". Псевдоніми залишай як є.
- Номер частини — це лише окрема позначка після назви книги
  (ч1, частина 3, розділ XII, part 2, глава 4, число в кінці).
  Слова "частина", "розділ" чи числівники, що є частиною самої назви,
  не є номером частини: "П'ята частина світу" → part 1.
`;

const RESPONSE_SCHEMA = {
  type: "json_schema",
  json_schema: {
    name: "audiobooks",
    strict: true,
    schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "integer" },
              author: { type: ["string", "null"] },
              title: { type: ["string", "null"] },
              part: { type: "integer" },
              confidence: { type: "number" },
            },
            required: ["id", "author", "title", "part", "confidence"],
          },
        },
      },
      required: ["items"],
    },
  },
};

function norm(value: string): string {
  return value
    .normalize("NFC")
    .toLocaleLowerCase("uk")
    .replace(/&#0?39;/g, "'")
    .replace(/['’ʼ`]/g, "")
    .replace(/[-–—_.,!?…:;"«»()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function authorMatches(actual: string | null, expected: string | string[]): boolean {
  if (!actual) return false;
  const tokens = (s: string) => norm(s).split(" ").sort().join(" ");
  return [expected].flat().some((e) => tokens(e) === tokens(actual));
}

// Строге порівняння: враховує порядок слів ("Іван Франко" ≠ "Франко Іван").
function authorExact(actual: string | null, expected: string | string[]): boolean {
  if (!actual) return false;
  return [expected].flat().some((e) => norm(e) === norm(actual));
}

function titleMatches(actual: string | null, expected: string | string[]): boolean {
  if (!actual) return false;
  return [expected].flat().some((e) => norm(e) === norm(actual));
}

function parseItems(content: string): Item[] {
  const cleaned = content.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("немає JSON");
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed.items)) throw new Error("немає items");
  return parsed.items;
}

type CallStats = {
  ms: number;
  completionTokens: number;
  reasoningTokens: number;
};

async function callModel(
  model: ModelConfig,
  mode: Mode,
  batch: { id: number; filename: string }[],
): Promise<{ items: Item[]; stats: CallStats }> {
  const fast = mode !== "as-is";
  const useSchema = mode.startsWith("schema");
  const body = {
    model: model.id,
    temperature: 0,
    max_tokens: fast ? 300 + batch.length * 120 : 4000,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(batch) },
    ],
    ...(fast ? model.fastParams : {}),
    ...(useSchema ? { response_format: RESPONSE_SCHEMA } : {}),
  };

  const startedAt = performance.now();
  const response = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: {
      completion_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  };
  const stats: CallStats = {
    ms: performance.now() - startedAt,
    completionTokens: data.usage?.completion_tokens ?? 0,
    reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
  };
  const content = data.choices?.[0]?.message?.content ?? "";
  return { items: parseItems(content), stats };
}

type CaseResult = {
  filename: string;
  actual: Item | null;
  author: boolean;
  authorExact: boolean;
  title: boolean;
  part: boolean;
  error?: string;
};

type RunSummary = {
  model: string;
  mode: Mode;
  cases: number;
  authorPct: number;
  authorOrderPct: number;
  titlePct: number;
  partPct: number;
  allPct: number;
  errors: number;
  totalSec: number;
  secPerFile: number;
  avgCompletionTokensPerFile: number;
  avgReasoningTokensPerFile: number;
  results: CaseResult[];
};

async function runMode(
  model: ModelConfig,
  mode: Mode,
  dataset: TestCase[],
): Promise<RunSummary> {
  const batchSize = mode.endsWith("-b10") ? 10 : 1;
  const results: CaseResult[] = [];
  let totalMs = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;

  for (let i = 0; i < dataset.length; i += batchSize) {
    const slice = dataset.slice(i, i + batchSize);
    const batch = slice.map((t, j) => ({
      id: i + j,
      filename: path.parse(t.filename).name,
    }));

    let items: Item[] = [];
    let error: string | undefined;
    const startedAt = performance.now();
    try {
      const r = await callModel(model, mode, batch);
      items = r.items;
      completionTokens += r.stats.completionTokens;
      reasoningTokens += r.stats.reasoningTokens;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    totalMs += performance.now() - startedAt;

    const byId = new Map(items.map((it) => [it.id, it]));
    for (const [j, test] of slice.entries()) {
      const actual = byId.get(i + j) ?? null;
      const res: CaseResult = {
        filename: test.filename,
        actual,
        author: authorMatches(actual?.author ?? null, test.author),
        authorExact: authorExact(actual?.author ?? null, test.author),
        title: titleMatches(actual?.title ?? null, test.title),
        part: actual?.part === test.part,
        ...(error || !actual ? { error: error ?? "немає результату для id" } : {}),
      };
      results.push(res);
      const mark = (ok: boolean) => (ok ? "✓" : "✗");
      process.stdout.write(
        `  ${mark(res.author)}${mark(res.title)}${mark(res.part)} ${test.filename}` +
          (res.error ? `  [${res.error}]` : "") +
          (!res.author || !res.title ? `  → ${actual?.author} | ${actual?.title}` : "") +
          "\n",
      );
    }
  }

  const n = results.length;
  const pct = (k: number) => Number(((k / n) * 100).toFixed(1));
  return {
    model: model.id,
    mode,
    cases: n,
    authorPct: pct(results.filter((r) => r.author).length),
    authorOrderPct: pct(results.filter((r) => r.authorExact).length),
    titlePct: pct(results.filter((r) => r.title).length),
    partPct: pct(results.filter((r) => r.part).length),
    allPct: pct(results.filter((r) => r.author && r.title && r.part).length),
    errors: results.filter((r) => r.error).length,
    totalSec: Number((totalMs / 1000).toFixed(1)),
    secPerFile: Number((totalMs / 1000 / n).toFixed(2)),
    avgCompletionTokensPerFile: Math.round(completionTokens / n),
    avgReasoningTokensPerFile: Math.round(reasoningTokens / n),
    results,
  };
}

function lms(args: string[]): void {
  execFileSync("lms", args, { stdio: ["ignore", "ignore", "inherit"] });
}

function argList(name: string): string[] | null {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? "").split(",").filter(Boolean);
}

async function main(): Promise<void> {
  const dataset = JSON.parse(await fs.readFile(DATASET, "utf8")) as TestCase[];
  const modelIds = argList("--models");
  const models = modelIds ? MODELS.filter((m) => modelIds.includes(m.id)) : MODELS;
  const modes = (argList("--modes") as Mode[] | null) ?? ALL_MODES;

  let summaries: RunSummary[] = [];
  try {
    summaries = JSON.parse(await fs.readFile(REPORT, "utf8")).runs ?? [];
  } catch {
    // звіту ще немає
  }

  for (const model of models) {
    console.log(`\n### ${model.id}: завантаження…`);
    lms(["unload", "--all"]);
    lms(["load", model.id, "-c", "6144", "--parallel", "1", "-y", ...model.loadArgs]);

    // Прогрів, щоб час завантаження/компіляції не потрапив у заміри.
    await callModel(model, "nothink", [{ id: 0, filename: "Франко Іван - Захар Беркут" }]).catch(() => {});

    for (const mode of modes) {
      console.log(`\n=== ${model.id} / ${mode} ===`);
      const summary = await runMode(model, mode, dataset);
      const { results: _, ...short } = summary;
      console.log(JSON.stringify(short));
      summaries = summaries.filter((s) => !(s.model === model.id && s.mode === mode));
      summaries.push(summary);
      await fs.writeFile(
        REPORT,
        JSON.stringify({ date: new Date().toISOString(), runs: summaries }, null, 2),
        "utf8",
      );
    }
  }

  lms(["unload", "--all"]);

  console.log("\n| Модель | Режим | Усе вірно | Автор | Автор (порядок) | Назва | Частина | Помилок | с/файл | токенів/файл (з них міркування) |");
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const s of summaries) {
    console.log(
      `| ${s.model} | ${s.mode} | ${s.allPct}% | ${s.authorPct}% | ${s.authorOrderPct ?? "—"}% | ${s.titlePct}% | ${s.partPct}% | ${s.errors} | ${s.secPerFile} | ${s.avgCompletionTokensPerFile} (${s.avgReasoningTokensPerFile}) |`,
    );
  }
  console.log(`\nЗвіт: ${path.resolve(REPORT)}`);
}

main().catch((error) => {
  console.error("Критична помилка:", error);
  process.exitCode = 1;
});

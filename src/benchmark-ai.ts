import fs from "node:fs/promises";
import path from "node:path";
import { Agent, setGlobalDispatcher } from "undici";

setGlobalDispatcher(
  new Agent({
    headersTimeout: 900000,
    bodyTimeout: 900000,
  }),
);

const ROOT_DIR = "C:\\audio";
const API_URL = "http://127.0.0.1:1235/v1/chat/completions";

// Вкажи ID моделі, яка завантажена в LM Studio.
const MODEL = "qwen3.8-4b-distill";

const TIMEOUT_MS = 900000;

type TestCase = {
  filename: string;
  author: string;
  title: string;
  part: number;
};

type AIResult = {
  id: number;
  author: string | null;
  title: string | null;
  part: number;
  confidence: number;
};

type BenchmarkResult = {
  filename: string;
  expected: {
    author: string;
    title: string;
    part: number;
  };
  actual: AIResult | null;
  authorCorrect: boolean;
  titleCorrect: boolean;
  partCorrect: boolean;
  validJson: boolean;
  durationMs: number;
  error?: string;
};

function normalize(value: string): string {
  return value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("uk");
}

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
`;

async function findFile(
  dir: string,
  filename: string,
): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      const found = await findFile(fullPath, filename);
      if (found) return found;
    } else if (
      entry.isFile() &&
      normalize(entry.name) === normalize(filename)
    ) {
      return fullPath;
    }
  }

  return null;
}

function extractResult(content: string): AIResult {
  const cleaned = content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end === -1) {
    throw new Error("Модель не повернула JSON");
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));

  if (!Array.isArray(parsed.items) || !parsed.items[0]) {
    throw new Error("У JSON відсутній масив items");
  }

  const item = parsed.items[0];

  if (
    typeof item.id !== "number" ||
    !("author" in item) ||
    !("title" in item) ||
    typeof item.part !== "number" ||
    typeof item.confidence !== "number"
  ) {
    throw new Error("Неправильна структура відповіді");
  }

  return item as AIResult;
}

async function analyze(filename: string): Promise<{
  result: AIResult;
  durationMs: number;
}> {
  const input = [
    {
      id: 0,
      filename: path.parse(filename).name,
    },
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify(input) },
        ],
        temperature: 0,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `LM Studio API ${response.status}: ${await response.text()}`,
      );
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string };
      }>;
    };

    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error("Порожня відповідь від моделі");
    }

    return {
      result: extractResult(content),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function main(): Promise<void> {
  const datasetPath = path.resolve("benchmark/benchmark-dataset.json");
  const dataset = JSON.parse(
    await fs.readFile(datasetPath, "utf8"),
  ) as TestCase[];

  const results: BenchmarkResult[] = [];

  console.log("\n=== AUDIOBOOK AI BENCHMARK ===");
  console.log(`Модель: ${MODEL}`);
  console.log(`Тестів: ${dataset.length}`);

  for (const [index, test] of dataset.entries()) {
    console.log(
      `\n[${index + 1}/${dataset.length}] ${test.filename}`,
    );

    const filePath = await findFile(ROOT_DIR, test.filename);

    if (!filePath) {
      console.log("Файл не знайдено — пропускаємо.");

      results.push({
        filename: test.filename,
        expected: {
          author: test.author,
          title: test.title,
          part: test.part,
        },
        actual: null,
        authorCorrect: false,
        titleCorrect: false,
        partCorrect: false,
        validJson: false,
        durationMs: 0,
        error: "Файл не знайдено в C:\\audio",
      });

      continue;
    }

    try {
      const { result, durationMs } = await analyze(test.filename);

      const authorCorrect =
        normalize(result.author ?? "") === normalize(test.author);

      const titleCorrect =
        normalize(result.title ?? "") === normalize(test.title);

      const partCorrect = result.part === test.part;

      results.push({
        filename: test.filename,
        expected: {
          author: test.author,
          title: test.title,
          part: test.part,
        },
        actual: result,
        authorCorrect,
        titleCorrect,
        partCorrect,
        validJson: true,
        durationMs,
      });

      console.log(
        `Автор: ${authorCorrect ? "OK" : "ПОМИЛКА"} | ` +
        `Назва: ${titleCorrect ? "OK" : "ПОМИЛКА"} | ` +
        `Частина: ${partCorrect ? "OK" : "ПОМИЛКА"}`,
      );

      console.log(`Час: ${(durationMs / 1000).toFixed(1)} сек.`);
      console.log(`Відповідь: ${JSON.stringify(result)}`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      console.log(`Помилка: ${message}`);

      results.push({
        filename: test.filename,
        expected: {
          author: test.author,
          title: test.title,
          part: test.part,
        },
        actual: null,
        authorCorrect: false,
        titleCorrect: false,
        partCorrect: false,
        validJson: false,
        durationMs: 0,
        error: message,
      });
    }
  }

  const total = results.length;
  const found = results.filter((r) => r.actual !== null);
  const valid = results.filter((r) => r.validJson);

  const accuracy = (count: number) =>
    total ? ((count / total) * 100).toFixed(1) : "0.0";

  const averageTime = found.length
    ? found.reduce((sum, r) => sum + r.durationMs, 0) /
      found.length /
      1000
    : 0;

  const report = {
    model: MODEL,
    date: new Date().toISOString(),
    summary: {
      total,
      validJson: valid.length,
      authorAccuracy: `${accuracy(results.filter((r) => r.authorCorrect).length)}%`,
      titleAccuracy: `${accuracy(results.filter((r) => r.titleCorrect).length)}%`,
      partAccuracy: `${accuracy(results.filter((r) => r.partCorrect).length)}%`,
      averageTimeSeconds: Number(averageTime.toFixed(2)),
    },
    results,
  };

  await fs.mkdir("benchmark", { recursive: true });

  const reportPath = path.resolve("benchmark/results.json");

  await fs.writeFile(
    reportPath,
    JSON.stringify(report, null, 2),
    "utf8",
  );

  console.log("\n=== РЕЗУЛЬТАТИ ===");
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`\nЗвіт збережено: ${reportPath}`);
  console.log("Аудіофайли не змінювалися.");
}

main().catch((error) => {
  console.error("\nКритична помилка:", error);
  process.exitCode = 1;
});
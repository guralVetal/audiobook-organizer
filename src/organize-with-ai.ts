
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Agent, setGlobalDispatcher } from "undici";

setGlobalDispatcher(
  new Agent({
    headersTimeout: 900000,
    bodyTimeout: 900000,
  })
);

const ROOT_DIR = "C:\\audio";
const API_URL = "http://127.0.0.1:1234/v1/chat/completions";

// Налаштування підібрані бенчмарком (src/benchmark-models.ts,
// звіт: benchmark/model-comparison.json):
//   qwen3.8-4b-distill, без міркувань, пакети по 10 + очищення назв
//   → ~2.3 с/файл, ~92% повністю правильних результатів.
// Точніша, але ~5 разів повільніша альтернатива (95%, ~11.5 с/файл):
// const MODEL = "qwen-3-8b-instruct";
const MODEL = "qwen3.8-4b-distill";

// Пакетами модель краще визначає авторів і не обробляє
// системний промпт заново для кожного файлу.
const BATCH_SIZE = 10;
const MIN_CONFIDENCE = 0.75;

// Параметри завантаження моделі. --parallel 1 критичний для GPU з 4 ГБ:
// з 4 слотами (типово) кеш контексту не вміщується у VRAM і генерація
// сповільнюється приблизно втричі.
const LMS_LOAD_ARGS = ["--gpu", "max", "-c", "6144", "--parallel", "1"];

// Вимикає міркування (reasoning): у ~4 рази менше токенів на файл,
// без втрати точності в пакетному режимі.
const REASONING_PARAMS = { reasoning_effort: "none" };

// Структурований вивід гарантує валідний JSON потрібної форми.
const RESPONSE_FORMAT = {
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

const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".m4b",
  ".aac",
  ".flac",
  ".ogg",
  ".opus",
  ".wma",
  ".wav",
]);

type AIResult = {
  id: number;
  author: string | null;
  title: string | null;
  part: number;
  confidence: number;
};

type AudioFile = {
  path: string;
  filename: string;
};

type PlannedMove = {
  source: string;
  target: string;
  author: string;
  title: string;
  part: number;
};

function normalize(value: string): string {
  return value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("uk");
}

function safeName(value: string): string {
  const result = value
    .normalize("NFC")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "");

  if (!result) {
    throw new Error("Порожня назва папки");
  }

  return result;
}

const PART_WORDS = String.raw`(?:частина|част\.?|ч\.?|розділ|глава|part|chapter)`;

// Без міркувань модель іноді лишає в назві номер частини або службові
// слова ("Три товариші, част. 3", "Тигролови (аудіокнига українською) 01").
function cleanTitle(title: string): string {
  return title
    .replace(/\(?\s*(?:аудіокнига|audiobook)(?:\s+українською)?\s*\)?/giu, " ")
    .replace(
      new RegExp(String.raw`[\s,.\-–—(]*${PART_WORDS}\s*[\dIVXLC]+\s*\)?\s*$`, "iu"),
      "",
    )
    .replace(/\s+\d{1,3}$/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Завантажує модель у LM Studio з потрібними параметрами,
// якщо вона ще не завантажена або завантажена з кількома слотами.
function ensureModelLoaded(): void {
  type LoadedModel = { identifier: string; parallel?: number };
  let loaded: LoadedModel[];

  try {
    loaded = JSON.parse(
      execFileSync("lms", ["ps", "--json"], { encoding: "utf8" }),
    );
  } catch {
    console.warn(
      "Не вдалося викликати lms — переконайся, що модель завантажена " +
        `з параметрами: lms load ${MODEL} ${LMS_LOAD_ARGS.join(" ")}`,
    );
    return;
  }

  const current = loaded.find((m) => m.identifier === MODEL);

  if (current?.parallel === 1) return;

  if (current) {
    console.log(
      `Модель завантажена з parallel=${current.parallel} — перезавантажую з parallel=1…`,
    );
    execFileSync("lms", ["unload", MODEL], { stdio: "ignore" });
  } else {
    console.log(`Завантажую модель ${MODEL}…`);
  }

  execFileSync("lms", ["load", MODEL, ...LMS_LOAD_ARGS, "-y"], {
    stdio: "ignore",
  });
}

async function getAudioFiles(dir: string): Promise<AudioFile[]> {
  const result: AudioFile[] = [];

  async function scan(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        await scan(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      const extension = path.extname(entry.name).toLowerCase();

      if (!AUDIO_EXTENSIONS.has(extension)) continue;

      // Не обробляємо файли, які вже мають
      // нормалізовану назву "Частина N".
      if (/^частина\s+\d+$/i.test(path.parse(entry.name).name)) {
        continue;
      }

      result.push({
        path: fullPath,
        filename: entry.name,
      });
    }
  }

  await scan(dir);
  return result;
}

function extractJson(content: string): AIResult[] {
  const cleaned = content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end === -1) {
    throw new Error("Qwen не повернула коректний JSON");
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));

  if (!Array.isArray(parsed.items)) {
    throw new Error("У відповіді відсутній масив items");
  }

  return parsed.items;
}

async function analyzeBatch(
  files: AudioFile[],
  startId: number,
): Promise<AIResult[]> {
  const input = files.map((file, index) => ({
    id: startId + index,
    filename: path.parse(file.filename).name,
  }));

  const systemPrompt = `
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

  const body = {
    model: MODEL,
    messages: [
      {
        role: "system",
        content: systemPrompt,
      },
      {
        role: "user",
        content: JSON.stringify(input),
      },
    ],
    temperature: 0,
    max_tokens: 300 + files.length * 120,
    ...REASONING_PARAMS,
    response_format: RESPONSE_FORMAT,
  };

 const controller = new AbortController();

const timeout = setTimeout(() => {
  controller.abort();
}, 300000); // 5 хвилин

let response: Response;

try {
  response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
} catch (error) {
  console.error("Деталі підключення до LM Studio:", error);
  throw error;
} finally {
  clearTimeout(timeout);
}

  if (!response.ok) {
    throw new Error(
      `LM Studio API error ${response.status}: ${await response.text()}`,
    );
  }

  const data = await response.json() as {
    choices?: Array<{
      message?: {
        content?: string;
      };
    }>;
  };

  const content = data.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error("Порожня відповідь від Qwen");
  }

  return extractJson(content).map((item) => ({
    ...item,
    title: item.title ? cleanTitle(item.title) || null : item.title,
  }));
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  console.log("\n=== AUDIOBOOK ORGANIZER AI ===");
  console.log(`Модель: ${MODEL}`);
  console.log(`Каталог: ${ROOT_DIR}`);
  console.log(`Режим: ${apply ? "ПЕРЕМІЩЕННЯ" : "ПОПЕРЕДНІЙ ПЕРЕГЛЯД"}`);

  const files = await getAudioFiles(ROOT_DIR);

  console.log(`\nЗнайдено аудіофайлів: ${files.length}`);

  if (files.length === 0) {
    console.log("Аудіофайлів не знайдено.");
    return;
  }

  ensureModelLoaded();
  const startedAt = Date.now();

  const planned: PlannedMove[] = [];
  const review: string[] = [];
  const reservedTargets = new Set<string>();

  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);

    console.log(
      `\nАналіз ${i + 1}–${i + batch.length} із ${files.length}...`,
    );

    try {
      const results = await analyzeBatch(batch, i);

      const resultMap = new Map(
        results.map((item) => [item.id, item]),
      );

      for (const [j, file] of batch.entries()) {
        const result = resultMap.get(i + j);

        if (!result) {
          review.push(`${file.filename} — немає результату Qwen`);
          continue;
        }

        if (
          !result.author ||
          !result.title ||
          !Number.isInteger(result.part) ||
          result.part < 1 ||
          !Number.isFinite(result.confidence) ||
          result.confidence < MIN_CONFIDENCE
        ) {
          review.push(
            `${file.filename} — невпевнений результат (${result.confidence})`,
          );
          continue;
        }

        const author = safeName(result.author);
        const title = safeName(result.title);

        const extension = path.extname(file.filename).toLowerCase();

        const target = path.join(
          ROOT_DIR,
          author,
          title,
          `Частина ${result.part}${extension}`,
        );

        const targetKey = normalize(target);

        if (reservedTargets.has(targetKey)) {
          review.push(`${file.filename} — конфлікт цільового файлу`);
          continue;
        }

        reservedTargets.add(targetKey);

        try {
          await fs.access(target);
          review.push(`${file.filename} — цільовий файл вже існує`);
          continue;
        } catch {
          // Цільового файлу немає — можна планувати.
        }

        planned.push({
          source: file.path,
          target,
          author,
          title,
          part: result.part,
        });
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      console.error(`Помилка пакета: ${message}`);

      for (const file of batch) {
        review.push(`${file.filename} — помилка аналізу пакета`);
      }
    }
  }

  console.log("\n=== ПЛАН СОРТУВАННЯ ===");

  for (const move of planned) {
    console.log(`\n📚 ${move.author}`);
    console.log(`   📖 ${move.title}`);
    console.log(`   ${path.basename(move.source)}`);
    console.log(`   → Частина ${move.part}${path.extname(move.source)}`);
  }

  console.log("\n=== ПОТРЕБУЮТЬ ПЕРЕВІРКИ ===");

  if (review.length === 0) {
    console.log("Немає.");
  } else {
    for (const item of review) {
      console.log(`⚠️ ${item}`);
    }
  }

  console.log("\n=== ПІДСУМОК ===");
  console.log(`Знайдено файлів: ${files.length}`);
  console.log(`Готові до переміщення: ${planned.length}`);
  console.log(`Потребують перевірки: ${review.length}`);
  console.log(
    `Час аналізу: ${((Date.now() - startedAt) / 1000).toFixed(1)} с`,
  );

  if (!apply) {
    console.log("\nЦе попередній перегляд. Файли не змінювалися.");
    console.log("Для переміщення запусти команду з параметром --apply.");
    return;
  }

  let moved = 0;

  for (const move of planned) {
    try {
      await fs.mkdir(path.dirname(move.target), {
        recursive: true,
      });

      // Повторна перевірка перед переміщенням.
      try {
        await fs.access(move.target);
        console.log(`Пропущено: ціль вже існує — ${move.target}`);
        continue;
      } catch {
        // Ціль відсутня.
      }

      await fs.rename(move.source, move.target);

      moved++;
      console.log(`Переміщено: ${path.basename(move.source)}`);
    } catch (error) {
      console.error(
        `Помилка переміщення ${move.source}:`,
        error,
      );
    }
  }

  console.log(`\nПереміщено файлів: ${moved}`);
}

main().catch((error) => {
  console.error("\nКритична помилка:", error);
  process.exitCode = 1;
});

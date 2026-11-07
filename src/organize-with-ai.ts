
import fs from "node:fs/promises";
import path from "node:path";
import { Agent, setGlobalDispatcher } from "undici";

setGlobalDispatcher(
  new Agent({
    headersTimeout: 900000,
    bodyTimeout: 900000,
  })
);

const ROOT_DIR = "C:\\audio";
const API_URL = "http://127.0.0.1:1235/v1/chat/completions";
// const MODEL = "qwen-3-8b-instruct";
const MODEL = "qwen3.8-4b-distill";

const BATCH_SIZE = 1;
const MIN_CONFIDENCE = 0.75;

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

  return extractJson(content);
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

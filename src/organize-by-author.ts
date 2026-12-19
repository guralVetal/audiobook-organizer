/*
  C:\audio\
│
├── Михайло Коцюбинський\
│   ├── На острові\
│   │   └── Частина 1.mp3
│   │
│   ├── Intermezzo\
│   │   └── Частина 1.mp3
│   │
│   └── Дебют\
│       └── Частина 1.mp3
│
├── Борис Грінченко\
│   ├── Дзвоник\
│   │   └── Частина 1.mp3
│   │
│   ├── Палії\
│   │   └── Частина 1.mp3
│   │
│   └── Олеся\
│       └── Частина 1.mp3
│
└── Роберт Шеклі\
    ├── Крамниця світів\
    │   └── Частина 1.mp3
    │
    ├── Зачіпка\
    │   └── Частина 1.mp3
    │
    └── Заєць\
        └── Частина 1.mp3
*/
import fs from "node:fs/promises";
import path from "node:path";
import { parseFile } from "music-metadata";

const INPUT_DIR = "C:\\audio";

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

// Потрібні лише теги: не вантажимо обкладинки, не скануємо файл заради тривалості.
const PARSE_OPTIONS = {
  duration: false,
  skipCovers: true,
} as const;

// Кількість файлів, що читаються одночасно.
const PARSE_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index] as T);
      }
    },
  );

  await Promise.all(workers);
  return results;
}

type AudioFile = {
  sourcePath: string;
  fileName: string;
  trackNumber: number | null;
};

type BookGroup = {
  title: string;
  artist: string;
  files: AudioFile[];
};

type ReviewItem = {
  fileName: string;
  reason: string;
};

function normalize(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ");
}

function safeName(value: string): string {
  let result = normalize(value)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();

  if (!result) result = "Без назви";

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(result)) {
    result = `_${result}`;
  }

  return result;
}

function compareFiles(a: AudioFile, b: AudioFile): number {
  if (a.trackNumber !== null && b.trackNumber !== null) {
    if (a.trackNumber !== b.trackNumber) {
      return a.trackNumber - b.trackNumber;
    }
  }

  if (a.trackNumber !== null) return -1;
  if (b.trackNumber !== null) return 1;

  return a.fileName.localeCompare(b.fileName, "uk-UA", {
    numeric: true,
    sensitivity: "base",
  });
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function scanFiles(): Promise<{
  groups: Map<string, BookGroup>;
  review: ReviewItem[];
  scanned: number;
}> {
  const groups = new Map<string, BookGroup>();
  const review: ReviewItem[] = [];

  const entries = await fs.readdir(INPUT_DIR, {
    withFileTypes: true,
  });

  const audioFiles = entries.filter(
    (entry) =>
      entry.isFile() &&
      AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
  );

  console.log(`Знайдено аудіофайлів: ${audioFiles.length}`);

  // Читаємо метадані паралельно (з обмеженням), а результати обробляємо
  // у вихідному порядку, щоб вивід і групування лишались детермінованими.
  const parsed = await mapWithConcurrency(
    audioFiles,
    PARSE_CONCURRENCY,
    async (entry) => {
      const sourcePath = path.join(INPUT_DIR, entry.name);
      try {
        return {
          entry,
          sourcePath,
          metadata: await parseFile(sourcePath, PARSE_OPTIONS),
        };
      } catch (error) {
        return { entry, sourcePath, error };
      }
    },
  );

  for (const result of parsed) {
    const { entry, sourcePath } = result;

    try {
      if (!("metadata" in result)) throw result.error;
      const { metadata } = result;
      const title = normalize(metadata.common.title ?? "");
      const artist = normalize(metadata.common.artist ?? "");

      if (!title) {
        review.push({
          fileName: entry.name,
          reason: "Відсутня назва твору (Title)",
        });
        continue;
      }

      if (!artist) {
        review.push({
          fileName: entry.name,
          reason: "Відсутній автор (Artist)",
        });
        continue;
      }

      if (
        title.localeCompare(artist, "uk-UA", {
          sensitivity: "base",
        }) === 0
      ) {
        review.push({
          fileName: entry.name,
          reason: "Автор збігається з назвою твору",
        });
        continue;
      }

      const trackNumber =
        typeof metadata.common.track.no === "number" &&
        metadata.common.track.no > 0
          ? metadata.common.track.no
          : null;

      const key = `${artist.toLocaleLowerCase("uk-UA")}|||${title.toLocaleLowerCase("uk-UA")}`;

      const file: AudioFile = {
        sourcePath,
        fileName: entry.name,
        trackNumber,
      };

      const group = groups.get(key);

      if (group) {
        group.files.push(file);
      } else {
        groups.set(key, {
          title,
          artist,
          files: [file],
        });
      }
    } catch (error) {
      review.push({
        fileName: entry.name,
        reason:
          error instanceof Error
            ? error.message
            : "Помилка читання метаданих",
      });
    }
  }

  return {
    groups,
    review,
    scanned: audioFiles.length,
  };
}

async function organize(
  groups: Map<string, BookGroup>,
  review: ReviewItem[],
  apply: boolean,
): Promise<void> {
  let plannedFiles = 0;
  let movedFiles = 0;
  let multiPartBooks = 0;
  let conflicts = 0;

  console.log(
    apply
      ? "\n=== ОРГАНІЗАЦІЯ ЗА АВТОРАМИ ==="
      : "\n=== ПОПЕРЕДНІЙ ПЕРЕГЛЯД ===",
  );

  for (const group of groups.values()) {
    group.files.sort(compareFiles);

    if (group.files.length > 1) {
      multiPartBooks++;
    }

    const authorDir = path.join(
      INPUT_DIR,
      safeName(group.artist),
    );

    const bookDir = path.join(
      authorDir,
      safeName(group.title),
    );

    // Папка конкретного твору вже існує — не перезаписуємо її
    if (await exists(bookDir)) {
      console.log(`[ПРОПУСК] ${group.artist} / ${group.title}`);
      console.log("  Папка твору вже існує.\n");
      conflicts++;
      continue;
    }

    const moves = group.files.map((file, index) => {
      const extension = path.extname(file.fileName).toLowerCase();

      return {
        sourcePath: file.sourcePath,
        targetPath: path.join(
          bookDir,
          `Частина ${index + 1}${extension}`,
        ),
        oldName: file.fileName,
        newName: `Частина ${index + 1}${extension}`,
      };
    });

    const targetNames = moves.map((move) =>
      move.targetPath.toLowerCase(),
    );

    if (new Set(targetNames).size !== targetNames.length) {
      console.log(`[КОНФЛІКТ] ${group.artist} / ${group.title}`);
      conflicts++;
      continue;
    }

    console.log(`📁 ${group.artist}`);
    console.log(`  📂 ${group.title}`);

    for (const move of moves) {
      console.log(`     ${move.oldName} → ${move.newName}`);
    }

    console.log("");

    plannedFiles += moves.length;

    if (!apply) continue;

    const movedInGroup: typeof moves = [];
    let bookDirCreated = false;

    try {
      // Папку автора можна використовувати повторно
      await fs.mkdir(authorDir, { recursive: true });

      // Папку твору створюємо лише якщо її ще немає
      await fs.mkdir(bookDir);
      bookDirCreated = true;

      for (const move of moves) {
        // Не дозволяємо перезаписати наявний файл
        if (await exists(move.targetPath)) {
          throw new Error(
            `Цільовий файл вже існує: ${move.targetPath}`,
          );
        }

        await fs.rename(move.sourcePath, move.targetPath);
        movedInGroup.push(move);
        movedFiles++;
      }
    } catch (error) {
      console.error(`Помилка: ${group.artist} / ${group.title}`);
      console.error(error);

      // Повертаємо файли на початкові місця
      for (const move of movedInGroup.reverse()) {
        try {
          await fs.rename(move.targetPath, move.sourcePath);
          movedFiles--;
        } catch (rollbackError) {
          console.error(
            `Не вдалося повернути ${move.oldName}:`,
            rollbackError,
          );
        }
      }

      if (bookDirCreated) {
        try {
          await fs.rmdir(bookDir);
        } catch {
          // Не видаляємо папку, якщо вона не порожня
        }
      }

      conflicts++;
    }
  }

  console.log("\n=== ФАЙЛИ ДЛЯ РУЧНОЇ ПЕРЕВІРКИ ===");

  if (review.length === 0) {
    console.log("Немає.");
  } else {
    for (const item of review) {
      console.log(`⚠️ ${item.fileName}`);
      console.log(`   ${item.reason}`);
    }
  }

  console.log("\n=== ПІДСУМОК ===");
  console.log(`Груп творів: ${groups.size}`);
  console.log(`Творів із кількома частинами: ${multiPartBooks}`);
  console.log(`Файлів у плані: ${plannedFiles}`);
  console.log(`Для ручної перевірки: ${review.length}`);
  console.log(`Конфліктів: ${conflicts}`);

  if (apply) {
    console.log(`Фактично переміщено файлів: ${movedFiles}`);
  } else {
    console.log("\nЦе лише попередній перегляд. Файли не переміщувалися.");
  }
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  console.log(`Вхідна папка: ${INPUT_DIR}`);

  const { groups, review } = await scanFiles();

  await organize(groups, review, apply);
}

main().catch((error) => {
  console.error("Критична помилка:", error);
  process.exitCode = 1;
});

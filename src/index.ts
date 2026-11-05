/*
  C:\audio\
├── На острові - Михайло Коцюбинський\
│   └── Частина 1.mp3
├── Дзвоник - Борис Грінченко\
│   └── Частина 1.mp3
└── Крамниця світів - Роберт Шеклі\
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

type AudioFile = {
  sourcePath: string;
  fileName: string;
  title: string;
  artist: string;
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
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ");
}

function makeGroupKey(title: string, artist: string): string {
  return `${normalize(title).toLocaleLowerCase("uk-UA")}|||${normalize(
    artist,
  ).toLocaleLowerCase("uk-UA")}`;
}

function safeFolderName(value: string): string {
  let result = value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();

  if (!result) {
    result = "Без назви";
  }

  // Windows не дозволяє такі назви файлів і папок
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

  if (a.trackNumber !== null && b.trackNumber === null) {
    return -1;
  }

  if (a.trackNumber === null && b.trackNumber !== null) {
    return 1;
  }

  return a.fileName.localeCompare(b.fileName, "uk-UA", {
    numeric: true,
    sensitivity: "base",
  });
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

  console.log(`Знайдено аудіофайлів: ${audioFiles.length}\n`);

  for (const entry of audioFiles) {
    const sourcePath = path.join(INPUT_DIR, entry.name);

    try {
      const metadata = await parseFile(sourcePath);
      const common = metadata.common;

      const title = normalize(common.title ?? "");
      const artist = normalize(common.artist ?? "");

      if (!title) {
        review.push({
          fileName: entry.name,
          reason: "Відсутня назва (Title)",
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

      // Не створюємо некоректну папку, якщо автор повторює назву книги
      if (
        title.localeCompare(artist, "uk-UA", {
          sensitivity: "base",
        }) === 0
      ) {
        review.push({
          fileName: entry.name,
          reason: `Автор збігається з назвою книги: "${title}"`,
        });
        continue;
      }

      const trackNumber =
        typeof common.track.no === "number" && common.track.no > 0
          ? common.track.no
          : null;

      const audioFile: AudioFile = {
        sourcePath,
        fileName: entry.name,
        title,
        artist,
        trackNumber,
      };

      const key = makeGroupKey(title, artist);
      const existingGroup = groups.get(key);

      if (existingGroup) {
        existingGroup.files.push(audioFile);
      } else {
        groups.set(key, {
          title,
          artist,
          files: [audioFile],
        });
      }
    } catch (error) {
      review.push({
        fileName: entry.name,
        reason:
          error instanceof Error
            ? `Помилка читання метаданих: ${error.message}`
            : "Невідома помилка читання метаданих",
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
  let multiFileGroups = 0;
  let conflicts = 0;
  let movedFiles = 0;

  console.log(apply ? "\n=== РЕЖИМ ВИКОНАННЯ ===" : "\n=== ПОПЕРЕДНІЙ ПЕРЕГЛЯД ===");
  console.log("Режим: групування за Title + Artist\n");

  for (const group of groups.values()) {
    group.files.sort(compareFiles);

    if (group.files.length > 1) {
      multiFileGroups++;
    }

    const folderName = safeFolderName(
      `${group.title} - ${group.artist}`,
    );

    const targetDir = path.join(INPUT_DIR, folderName);

    // Не об'єднуємо нові файли з уже наявною папкою
    try {
      await fs.access(targetDir);

      console.log(`[КОНФЛІКТ] ${folderName}`);
      console.log("  Цільова папка вже існує. Групу пропущено.\n");

      conflicts++;
      continue;
    } catch {
      // Папка не існує — можна продовжувати
    }

    const plannedMoves = group.files.map((file, index) => {
      const extension = path.extname(file.fileName).toLowerCase();
      const newName = `Частина ${index + 1}${extension}`;

      return {
        sourcePath: file.sourcePath,
        targetPath: path.join(targetDir, newName),
        oldName: file.fileName,
        newName,
      };
    });

    // Перевіряємо, чи не збігаються заплановані шляхи
    const targetPaths = plannedMoves.map((move) =>
      move.targetPath.toLocaleLowerCase("uk-UA"),
    );

    if (new Set(targetPaths).size !== targetPaths.length) {
      console.log(`[КОНФЛІКТ] ${folderName}`);
      console.log("  Виявлено дублікати цільових імен. Групу пропущено.\n");

      conflicts++;
      continue;
    }

    console.log(`📁 ${folderName}`);

    for (const move of plannedMoves) {
      console.log(`   ${move.oldName}`);
      console.log(`   → ${move.newName}`);
    }

    console.log("");

    plannedFiles += plannedMoves.length;

    if (!apply) {
      continue;
    }

    const movedInThisGroup: typeof plannedMoves = [];
    let directoryCreated = false;

    try {
      await fs.mkdir(targetDir);
      directoryCreated = true;

      for (const move of plannedMoves) {
        await fs.rename(move.sourcePath, move.targetPath);
        movedInThisGroup.push(move);
        movedFiles++;
      }
    } catch (error) {
      console.error(`Помилка під час переміщення: ${folderName}`);

      // Відкат уже переміщених файлів цієї групи
      for (const move of movedInThisGroup.reverse()) {
        try {
          await fs.rename(move.targetPath, move.sourcePath);
          movedFiles--;
        } catch (rollbackError) {
          console.error(
            `Не вдалося повернути файл ${move.oldName}:`,
            rollbackError,
          );
        }
      }

      if (directoryCreated) {
        try {
          await fs.rmdir(targetDir);
        } catch {
          // Папка могла залишитися, якщо відкат не вдався
        }
      }

      console.error(error);
      conflicts++;
    }
  }

  console.log("\n=== ФАЙЛИ ДЛЯ РУЧНОЇ ПЕРЕВІРКИ ===");

  if (review.length === 0) {
    console.log("Таких файлів немає.");
  } else {
    for (const item of review) {
      console.log(`⚠️ ${item.fileName}`);
      console.log(`   Причина: ${item.reason}`);
    }
  }

  console.log("\n=== ПІДСУМОК ===");
  console.log(`Оброблено аудіофайлів: ${plannedFiles + review.length}`);
  console.log(`Груп книг: ${groups.size}`);
  console.log(`Груп із кількома файлами: ${multiFileGroups}`);
  console.log(`Файлів у плані: ${plannedFiles}`);
  console.log(`Для ручної перевірки: ${review.length}`);
  console.log(`Конфліктів: ${conflicts}`);

  if (apply) {
    console.log(`Фактично переміщено файлів: ${movedFiles}`);
  } else {
    console.log("\nФайли НЕ переміщувалися.");
    console.log("Для виконання запусти: npm run organize");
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
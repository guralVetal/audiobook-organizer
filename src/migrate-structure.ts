/*
    міграція із структури "Назва твору - Автор" у структуру "Автор/Назва твору"
*/
import fs from "node:fs/promises";
import path from "node:path";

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

type Migration = {
  sourceDir: string;
  author: string;
  title: string;
  files: string[];
};

function safeName(value: string): string {
  let result = value
    .normalize("NFC")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "");

  if (!result) {
    throw new Error("Порожня назва папки");
  }

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(result)) {
    result = `_${result}`;
  }

  return result;
}

// Розділяємо за останнім " - ",
// щоб дефіси всередині назви твору не заважали.
function parseFolderName(folderName: string): {
  title: string;
  author: string;
} | null {
  const separatorIndex = folderName.lastIndexOf(" - ");

  if (separatorIndex <= 0) {
    return null;
  }

  const title = folderName.slice(0, separatorIndex).trim();
  const author = folderName.slice(separatorIndex + 3).trim();

  if (!title || !author) {
    return null;
  }

  return { title, author };
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function scan(): Promise<{
  migrations: Migration[];
  review: string[];
}> {
  const migrations: Migration[] = [];
  const review: string[] = [];

  const entries = await fs.readdir(INPUT_DIR, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const parsed = parseFolderName(entry.name);

    if (!parsed) {
      review.push(
        `${entry.name} — не вдалося визначити назву твору та автора`,
      );
      continue;
    }

    const sourceDir = path.join(INPUT_DIR, entry.name);

    const contents = await fs.readdir(sourceDir, {
      withFileTypes: true,
    });

    // Не мігруємо папку частково, якщо в ній є підпапки
    if (contents.some((item) => item.isDirectory())) {
      review.push(
        `${entry.name} — містить вкладені папки`,
      );
      continue;
    }

    const unsupportedFiles = contents.filter(
      (item) =>
        item.isFile() &&
        !AUDIO_EXTENSIONS.has(path.extname(item.name).toLowerCase()),
    );

    if (unsupportedFiles.length > 0) {
      review.push(
        `${entry.name} — містить файли невідомого типу: ${unsupportedFiles
          .map((file) => file.name)
          .join(", ")}`,
      );
      continue;
    }

    const files = contents
      .filter(
        (item) =>
          item.isFile() &&
          AUDIO_EXTENSIONS.has(path.extname(item.name).toLowerCase()),
      )
      .map((item) => item.name);

    if (files.length === 0) {
      review.push(`${entry.name} — аудіофайлів не знайдено`);
      continue;
    }

    migrations.push({
      sourceDir,
      author: safeName(parsed.author),
      title: safeName(parsed.title),
      files,
    });
  }

  return { migrations, review };
}

async function migrate(
  migrations: Migration[],
  review: string[],
  apply: boolean,
): Promise<void> {
  let plannedFiles = 0;
  let migratedFiles = 0;
  let conflicts = 0;

  console.log(
    apply
      ? "\n=== ВИКОНАННЯ МІГРАЦІЇ ==="
      : "\n=== ПОПЕРЕДНІЙ ПЕРЕГЛЯД ===",
  );

  for (const migration of migrations) {
    const authorDir = path.join(INPUT_DIR, migration.author);
    const bookDir = path.join(authorDir, migration.title);

    // Не об'єднуємо з уже наявною папкою твору
    if (await exists(bookDir)) {
      console.log(
        `[ПРОПУСК] ${migration.author} / ${migration.title}`,
      );
      console.log("  Цільова папка вже існує.\n");

      conflicts++;
      continue;
    }

    const sourceNames = new Set(
      migration.files.map((file) => file.toLowerCase()),
    );

    if (sourceNames.size !== migration.files.length) {
      console.log(
        `[КОНФЛІКТ] ${migration.author} / ${migration.title}`,
      );
      console.log("  Виявлено однакові назви файлів.\n");

      conflicts++;
      continue;
    }

    console.log(`📁 ${migration.author}`);
    console.log(`  📂 ${migration.title}`);

    for (const file of migration.files) {
      console.log(`     ${file}`);
    }

    console.log("");

    plannedFiles += migration.files.length;

    if (!apply) continue;

    const movedFiles: string[] = [];
    let bookDirCreated = false;

    try {
      // Папку автора можна використовувати повторно
      await fs.mkdir(authorDir, { recursive: true });

      // Папка твору повинна бути новою
      await fs.mkdir(bookDir);
      bookDirCreated = true;

      for (const file of migration.files) {
        const sourcePath = path.join(migration.sourceDir, file);
        const targetPath = path.join(bookDir, file);

        if (await exists(targetPath)) {
          throw new Error(`Файл вже існує: ${targetPath}`);
        }

        await fs.rename(sourcePath, targetPath);
        movedFiles.push(file);
        migratedFiles++;
      }

      // Видаляємо стару папку, якщо вона порожня
      await fs.rmdir(migration.sourceDir);

    } catch (error) {
      console.error(
        `Помилка міграції: ${migration.author} / ${migration.title}`,
      );
      console.error(error);

      // Відкат переміщених файлів
      for (const file of movedFiles.reverse()) {
        try {
          await fs.rename(
            path.join(bookDir, file),
            path.join(migration.sourceDir, file),
          );

          migratedFiles--;
        } catch (rollbackError) {
          console.error(
            `Не вдалося повернути файл ${file}:`,
            rollbackError,
          );
        }
      }

      if (bookDirCreated) {
        try {
          await fs.rmdir(bookDir);
        } catch {
          // Не видаляємо непорожню папку
        }
      }

      conflicts++;
    }
  }

  console.log("\n=== ПОТРЕБУЮТЬ РУЧНОЇ ПЕРЕВІРКИ ===");

  if (review.length === 0) {
    console.log("Немає.");
  } else {
    for (const item of review) {
      console.log(`⚠️ ${item}`);
    }
  }

  console.log("\n=== ПІДСУМОК ===");
  console.log(`Папок творів у плані: ${migrations.length}`);
  console.log(`Файлів у плані: ${plannedFiles}`);
  console.log(`Папок для перевірки: ${review.length}`);
  console.log(`Конфліктів: ${conflicts}`);

  if (apply) {
    console.log(`Переміщено файлів: ${migratedFiles}`);
  } else {
    console.log("\nФайли не переміщувалися.");
  }
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  console.log(`Вхідна папка: ${INPUT_DIR}`);

  const { migrations, review } = await scan();

  await migrate(migrations, review, apply);
}

main().catch((error) => {
  console.error("Критична помилка:", error);
  process.exitCode = 1;
});

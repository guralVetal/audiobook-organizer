import fs from "node:fs/promises";
import path from "node:path";

const ROOT_DIR = "C:\\audio";
const LIST_FILE = path.join(process.cwd(), "books.txt");

// Додавай сюди авторів, яких потрібно розпізнавати.
// Порядок не має значення: скрипт перевірятиме найдовші імена першими.
const AUTHORS = [
  "Лоран Гунель",
  "Фрідріх Ніцше",
  "Михайло Коцюбинський",
  "Борис Грінченко",
  "Роберт Шеклі",
];

const AUDIO_EXTENSIONS = new Set([
  ".mp3", ".m4a", ".m4b", ".aac",
  ".flac", ".ogg", ".opus", ".wma", ".wav",
]);

type Book = {
  source: string;
  author: string;
  title: string;
  part: number;
  extension: string;
};

function normalize(value: string): string {
  return value
    .normalize("NFC")
    .replace(/_/g, " ")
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

  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(result)
    ? `_${result}`
    : result;
}

function romanToNumber(value: string): number | null {
  const roman = value
    .toUpperCase()
    .replace(/І/g, "I")
    .replace(/В/g, "V")
    .replace(/Х/g, "X");

  const values: Record<string, number> = {
    I: 1,
    II: 2,
    III: 3,
    IV: 4,
    V: 5,
    VI: 6,
    VII: 7,
    VIII: 8,
    IX: 9,
    X: 10,
  };

  return values[roman] ?? null;
}

function parseBook(
  filename: string,
): Omit<Book, "source" | "extension"> | null {
  let name = path.parse(filename).name
    .normalize("NFC")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let part = 1;

  // Визначення номера частини наприкінці назви
  const partMatch = name.match(
  /(?:^|\s)(?:частина|часть|part)\s*([0-9]+|[IVXІВХ]+)$/i,
);

  if (partMatch) {
    const value = partMatch[1];
    const parsed = /^\d+$/.test(value as string)
      ? Number(value)
      : romanToNumber(value as string);

    if (parsed !== null && parsed > 0) {
      part = parsed;
    }

    name = name.slice(0, partMatch.index).trim();
  }

  // Видаляємо службові позначення наприкінці
  name = name.replace(
    /(?:\s+)(?:аудіокнига(?:\s+українськ\w*)?|аудиокнига|audiobook|audio book|m4a)$/i,
    "",
  ).trim();

  // Найдовші імена перевіряємо першими
  const authors = [...AUTHORS].sort(
    (a, b) => b.length - a.length,
  );

  const normalizedName = normalize(name);

  for (const author of authors) {
    const normalizedAuthor = normalize(author);

    // Автор на початку назви
    if (normalizedName.startsWith(normalizedAuthor + " ")) {
      const title = name.slice(author.length).trim();

      if (title) {
        return {
          author: safeName(author),
          title: safeName(title),
          part,
        };
      }
    }

    // Автор наприкінці назви
    if (normalizedName.endsWith(" " + normalizedAuthor)) {
      const title = name.slice(
        0,
        name.length - author.length,
      ).trim();

      if (title) {
        return {
          author: safeName(author),
          title: safeName(title),
          part,
        };
      }
    }
  }

  return null;
}

async function getAudioFiles(dir: string): Promise<string[]> {
  const result: string[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (
        entry.isFile() &&
        AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        result.push(fullPath);
      }
    }
  }

  await walk(dir);
  return result;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  const lines = (await fs.readFile(LIST_FILE, "utf-8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const audioFiles = await getAudioFiles(ROOT_DIR);

  const migrations: {
    source: string;
    target: string;
  }[] = [];

  const review: string[] = [];
  const reservedTargets = new Set<string>();

  console.log(
    apply
      ? "\n=== ВИКОНАННЯ ==="
      : "\n=== ПОПЕРЕДНІЙ ПЕРЕГЛЯД ===",
  );

  for (const line of lines) {
    const parsed = parseBook(line);

    if (!parsed) {
      review.push(`${line} — не вдалося визначити автора`);
      continue;
    }

    const requestedName = normalize(path.parse(line).name);

    const matches = audioFiles.filter(
      (file) => normalize(path.parse(file).name) === requestedName,
    );

    if (matches.length !== 1) {
      review.push(
        `${line} — знайдено файлів: ${matches.length}`,
      );
      continue;
    }

    // Перевірку matches.length === 1 вже зроблено вище.
    const source = matches[0]!;
    const extension = path.extname(source).toLowerCase();

    const targetDir = path.join(
      ROOT_DIR,
      parsed.author,
      parsed.title,
    );

    const target = path.join(
      targetDir,
      `Частина ${parsed.part}${extension}`,
    );

    const targetKey = target.toLowerCase();

    if (
      await exists(target) ||
      reservedTargets.has(targetKey)
    ) {
      review.push(`${line} — цільовий файл вже існує`);
      continue;
    }

    reservedTargets.add(targetKey);
    migrations.push({ source, target });

    console.log(`📚 ${parsed.author}`);
    console.log(`   📖 ${parsed.title}`);
    console.log(`   ${path.basename(source)}`);
    console.log(`   → Частина ${parsed.part}${extension}\n`);
  }

  let moved = 0;

  if (apply) {
    for (const item of migrations) {
      let createdDir = false;

      try {
        const targetDir = path.dirname(item.target);

        await fs.mkdir(targetDir, { recursive: true });
        createdDir = true;

        if (await exists(item.target)) {
          throw new Error("Цільовий файл вже існує");
        }

        await fs.rename(item.source, item.target);
        moved++;

      } catch (error) {
        console.error(`Помилка: ${item.source}`, error);

        if (createdDir) {
          console.log("Перевір цільову папку вручну.");
        }
      }
    }
  }

  console.log("\n=== ПОТРЕБУЮТЬ ПЕРЕВІРКИ ===");

  if (review.length === 0) {
    console.log("Немає.");
  } else {
    review.forEach((item) => console.log(`⚠️ ${item}`));
  }

  console.log("\n=== ПІДСУМОК ===");
  console.log(`Рядків у списку: ${lines.length}`);
  console.log(`Знайдено для переміщення: ${migrations.length}`);
  console.log(`Потребують перевірки: ${review.length}`);
  console.log(`Переміщено: ${moved}`);

  if (!apply) {
    console.log("\nЦе попередній перегляд. Файли не змінювалися.");
  }
}

main().catch((error) => {
  console.error("Критична помилка:", error);
  process.exitCode = 1;
});
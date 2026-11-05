
import { readdir } from "node:fs/promises";
import path from "node:path";
import { parseFile } from "music-metadata";

const AUDIO_DIR = "C:\\audio";

async function main() {
  const entries = await readdir(AUDIO_DIR, {
    withFileTypes: true,
  });

  const files = entries.filter(
    (entry) =>
      entry.isFile() &&
      path.extname(entry.name).toLowerCase() === ".mp3",
  );

  for (const entry of files) {
    const filePath = path.join(AUDIO_DIR, entry.name);
    const metadata = await parseFile(filePath);
    const common = metadata.common;

    console.log("\n------------------------------");
    console.log("FILE:", entry.name);
    console.log("Title:", common.title);
    console.log("Album:", common.album);
    console.log("Artist:", common.artist);
    console.log("Artists:", common.artists);
    console.log("AlbumArtist:", common.albumartist);
    console.log("Track:", common.track);
    console.log("Disc:", common.disk);
  }
}

main().catch(console.error);

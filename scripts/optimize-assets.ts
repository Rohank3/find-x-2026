import fs from "fs";
import path from "path";
import sharp from "sharp";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

async function optimizeImageFile(
  filePath: string,
  options: { quality: number; generateWebp: boolean }
): Promise<void> {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath);
  if (![".png", ".jpg", ".jpeg", ".webp"].includes(ext)) return;
  if (base.includes(".min.") || base.includes("_lqip.")) return;

  const originalSize = fs.statSync(filePath).size;
  if (originalSize < 30 * 1024) return;

  try {
    const inputBuffer = fs.readFileSync(filePath);
    let optimizedBuffer: Buffer | null = null;

    if (ext === ".png") {
      optimizedBuffer = await sharp(inputBuffer)
        .png({ compressionLevel: 9, effort: 8, quality: Math.min(95, options.quality + 5) })
        .toBuffer();
    } else if (ext === ".jpg" || ext === ".jpeg") {
      optimizedBuffer = await sharp(inputBuffer)
        .jpeg({ quality: options.quality, mozjpeg: true })
        .toBuffer();
    } else if (ext === ".webp") {
      optimizedBuffer = await sharp(inputBuffer)
        .webp({ quality: options.quality, effort: 6 })
        .toBuffer();
    }

    if (optimizedBuffer && optimizedBuffer.length < originalSize) {
      fs.writeFileSync(filePath, optimizedBuffer);
      const pct = (((originalSize - optimizedBuffer.length) / originalSize) * 100).toFixed(1);
      console.log(
        `Optimized: ${path.relative(process.cwd(), filePath)} | ${formatBytes(originalSize)} -> ${formatBytes(optimizedBuffer.length)} (-${pct}%)`
      );
    }

    if (options.generateWebp && ext !== ".webp") {
      const webpPath = filePath.replace(/\.(png|jpg|jpeg)$/i, ".webp");
      const webpBuffer = await sharp(inputBuffer).webp({ quality: options.quality, effort: 6 }).toBuffer();
      const existingWebpSize = fs.existsSync(webpPath) ? fs.statSync(webpPath).size : Infinity;

      if (webpBuffer.length < originalSize && webpBuffer.length < existingWebpSize) {
        fs.writeFileSync(webpPath, webpBuffer);
        console.log(
          `Generated WebP: ${path.relative(process.cwd(), webpPath)} | ${formatBytes(webpBuffer.length)}`
        );
      }
    }
  } catch (err) {
    console.error(`Failed to optimize ${filePath}:`, err);
  }
}

async function walkAndOptimize(
  dir: string,
  options: { quality: number; generateWebp: boolean }
): Promise<void> {
  if (!fs.existsSync(dir)) {
    throw new Error(`Target directory does not exist: ${dir}`);
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkAndOptimize(fullPath, options);
    } else if (entry.isFile()) {
      await optimizeImageFile(fullPath, options);
    }
  }
}

async function main(): Promise<void> {
  const relDir = getArgValue("--dir") || "public";
  const parsedQuality = Number(getArgValue("--quality") || "80");
  const quality = Number.isFinite(parsedQuality)
    ? Math.max(10, Math.min(100, Math.round(parsedQuality)))
    : 80;
  const generateWebp = !process.argv.includes("--no-webp");

  const targetDir = path.resolve(process.cwd(), relDir);
  console.log(`Optimizing assets in ${relDir} (quality=${quality}, generateWebp=${generateWebp})...`);
  await walkAndOptimize(targetDir, { quality, generateWebp });

  if (process.argv.includes("--lqip")) {
    const bgPath = path.join(process.cwd(), "public", "assets", "bg_seamless.png");
    if (fs.existsSync(bgPath)) {
      const lqipPath = path.join(process.cwd(), "public", "assets", "bg_seamless_lqip.webp");
      const buf = await sharp(bgPath).resize({ width: 32 }).webp({ quality: 20 }).toBuffer();
      fs.writeFileSync(lqipPath, buf);
      console.log(`Generated LQIP: public/assets/bg_seamless_lqip.webp | ${formatBytes(buf.length)}`);
    }
  }

  console.log("Asset optimization complete.");
}

main().catch((err) => {
  console.error("Asset optimization failed:", err);
  process.exit(1);
});

import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { v4 as uuidv4 } from "uuid";
import {
  isSafeAssetFilename,
  isSafeFontId,
  MAX_PDF_BYTES_DEFAULT,
  validatePdfBytes,
} from "../common/file-validation";

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

@Injectable()
export class EngineService {
  private readonly logger = new Logger(EngineService.name);
  private readonly rootDir = path.resolve(__dirname, "..", "..");
  private readonly pythonDir = path.join(this.rootDir, "python");
  private readonly tmpDir = path.resolve(process.env.TEMP_DIR || os.tmpdir());
  private readonly maxFileBytes = Number(
    process.env.MAX_PDF_BYTES || MAX_PDF_BYTES_DEFAULT,
  );
  private readonly maxPages = Number(process.env.MAX_PDF_PAGES || 50);

  // Concurrency = 1 mutex to keep peak RAM safe inside 512 MB containers
  private lockChain: Promise<void> = Promise.resolve();
  private cachedPythonBin: string | null = null;

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async probePythonPymupdf(binPath: string): Promise<{
    ok: boolean;
    version?: string;
    error?: string;
  }> {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      const child = spawn(
        binPath,
        [
          "-c",
          'import json, pymupdf; print(json.dumps({"version": pymupdf.__version__}))',
        ],
        { env: { ...process.env, PYTHONUNBUFFERED: "1" } },
      );

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve({ ok: false, error: "Python health check timed out" });
      }, 5000);

      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 2048) stderr += d.toString();
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          resolve({
            ok: false,
            error: stderr.trim() || `Exited with code ${code}`,
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve({ ok: true, version: parsed.version });
        } catch {
          resolve({ ok: true });
        }
      });
    });
  }

  private async resolvePythonBin(): Promise<string> {
    if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
    if (this.cachedPythonBin) return this.cachedPythonBin;

    const candidates = [
      path.join(this.rootDir, ".venv", "bin", "python3"),
      "/app/.venv/bin/python3",
      "/opt/render/project/src/.venv/bin/python3",
      "python3",
    ];

    for (const candidate of candidates) {
      if (candidate !== "python3") {
        try {
          await fs.access(candidate);
        } catch {
          continue;
        }
      }
      const probe = await this.probePythonPymupdf(candidate);
      if (probe.ok) {
        this.cachedPythonBin = candidate;
        return candidate;
      }
    }

    return "python3";
  }

  async checkHealth(): Promise<{
    ok: boolean;
    engine: string;
    version?: string;
    error?: string;
  }> {
    const pyBin = await this.resolvePythonBin();
    const probe = await this.probePythonPymupdf(pyBin);
    if (!probe.ok) {
      this.cachedPythonBin = null;
      return {
        ok: false,
        engine: "pymupdf",
        error: probe.error || "pymupdf unavailable",
      };
    }
    return {
      ok: true,
      engine: "pymupdf",
      version: probe.version,
    };
  }

  private async execPython(
    scriptName: string,
    args: string[],
    timeoutMs = 60000,
  ): Promise<string> {
    const pyBin = await this.resolvePythonBin();
    const scriptPath = path.join(this.pythonDir, scriptName);

    return new Promise((resolve, reject) => {
      const child = spawn(pyBin, [scriptPath, ...args], {
        env: { ...process.env, PYTHONUNBUFFERED: "1" },
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let stderr = "";
      let aborted = false;

      const timer = setTimeout(() => {
        aborted = true;
        child.kill("SIGKILL");
        reject(
          new Error(
            `Python script ${scriptName} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      child.stdout.on("data", (d: Buffer) => {
        totalBytes += d.length;
        if (totalBytes > MAX_STDOUT_BYTES) {
          aborted = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(
            new Error(`Python script ${scriptName} output exceeded limit`),
          );
          return;
        }
        chunks.push(d);
      });

      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 16384) stderr += d.toString();
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        if (!aborted) reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (aborted) return;
        if (code !== 0) {
          this.logger.error(`${scriptName} exited ${code}: ${stderr}`);
          reject(new Error(stderr || `${scriptName} exited with code ${code}`));
        } else {
          resolve(Buffer.concat(chunks).toString("utf-8"));
        }
      });
    });
  }

  validatePdfBuffer(buf: Buffer | Uint8Array | undefined): void {
    validatePdfBytes(buf, this.maxFileBytes);
  }

  private async runSpanExtractor(
    pdfBuffer: Buffer | Uint8Array,
    mode: "spans" | "structure",
    page?: number,
  ): Promise<any> {
    this.validatePdfBuffer(pdfBuffer);

    return this.runExclusive(async () => {
      const jobDir = path.join(this.tmpDir, `job_ext_${uuidv4()}`);
      await fs.mkdir(jobDir, { recursive: true });
      const tmpPdf = path.join(jobDir, "input.pdf");
      try {
        await fs.writeFile(tmpPdf, pdfBuffer);
        const args = [tmpPdf];
        if (mode === "structure") {
          args.push("--mode", "structure");
        }
        if (page !== undefined) {
          args.push(String(page));
        }
        const out = await this.execPython("extract_spans.py", args);
        const parsed = JSON.parse(out);
        const pageCount =
          parsed.pageCount ?? parsed.metadata?.number_of_pages ?? 0;
        if (pageCount > this.maxPages) {
          throw new BadRequestException(
            `PDF exceeds max page limit (${this.maxPages})`,
          );
        }
        return parsed;
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        if (
          err.message?.includes("ValueError") ||
          err.message?.includes("FileDataError") ||
          err.message?.includes("password-protected")
        ) {
          throw new BadRequestException("Corrupted or password-protected PDF");
        }
        throw new InternalServerErrorException(
          `Span extraction failed: ${err.message}`,
        );
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async extractSpans(
    pdfBuffer: Buffer | Uint8Array,
    page?: number,
  ): Promise<any> {
    return this.runSpanExtractor(pdfBuffer, "spans", page);
  }

  async extractStructure(
    pdfBuffer: Buffer | Uint8Array,
    page?: number,
  ): Promise<any> {
    return this.runSpanExtractor(pdfBuffer, "structure", page);
  }

  async extractEmbeddedImage(
    pdfBuffer: Buffer | Uint8Array,
    assetName: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    this.validatePdfBuffer(pdfBuffer);
    if (!isSafeAssetFilename(assetName)) {
      throw new BadRequestException("Invalid asset identifier");
    }

    return this.runExclusive(async () => {
      const jobDir = path.join(this.tmpDir, `job_img_${uuidv4()}`);
      await fs.mkdir(jobDir, { recursive: true });
      const tmpPdf = path.join(jobDir, "input.pdf");
      const outImg = path.join(jobDir, "extracted.bin");
      try {
        await fs.writeFile(tmpPdf, pdfBuffer);
        const out = await this.execPython("extract_spans.py", [
          tmpPdf,
          "--extract-image",
          assetName,
          outImg,
        ]);
        const meta = JSON.parse(out);
        const buffer = await fs.readFile(outImg);
        return {
          buffer,
          contentType: meta.contentType || "image/png",
        };
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        if (
          err.message?.includes("not found") ||
          err.message?.includes("out of bounds") ||
          err.message?.includes("not an image")
        ) {
          throw new NotFoundException(`Embedded image not found: ${assetName}`);
        }
        if (err.message?.includes("ValueError")) {
          throw new BadRequestException(err.message);
        }
        throw new InternalServerErrorException(
          `Image extraction failed: ${err.message}`,
        );
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async extractEmbeddedFont(
    pdfBuffer: Buffer | Uint8Array,
    fontId: string,
  ): Promise<{ buffer: Buffer; contentType: string; ext: string }> {
    this.validatePdfBuffer(pdfBuffer);
    if (!isSafeFontId(fontId)) {
      throw new BadRequestException("Invalid font identifier");
    }

    return this.runExclusive(async () => {
      const jobDir = path.join(this.tmpDir, `job_font_${uuidv4()}`);
      await fs.mkdir(jobDir, { recursive: true });
      const tmpPdf = path.join(jobDir, "input.pdf");
      const outFont = path.join(jobDir, "extracted.font");
      try {
        await fs.writeFile(tmpPdf, pdfBuffer);
        const out = await this.execPython("extract_spans.py", [
          tmpPdf,
          "--extract-font",
          fontId,
          outFont,
        ]);
        const meta = JSON.parse(out);
        const buffer = await fs.readFile(outFont);
        return {
          buffer,
          contentType: meta.contentType || "font/ttf",
          ext: meta.ext || "ttf",
        };
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        if (err.message?.includes("Font not found")) {
          throw new NotFoundException(`Embedded font not found: ${fontId}`);
        }
        if (err.message?.includes("ValueError")) {
          throw new BadRequestException(err.message);
        }
        throw new InternalServerErrorException(
          `Font extraction failed: ${err.message}`,
        );
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async applyEdits(
    pdfBuffer: Buffer | Uint8Array,
    payload: {
      edits?: any[];
      overlays?: any[];
      formValues?: Record<string, any>;
      fontMappings?: Record<string, string>;
      customFontFiles?: Record<string, string>;
      password?: string;
      assets?: Record<string, Buffer>;
    },
  ): Promise<{ pdfBytes: Buffer; audit: any[] }> {
    this.validatePdfBuffer(pdfBuffer);

    return this.runExclusive(async () => {
      const jobDir = path.join(this.tmpDir, `job_edit_${uuidv4()}`);
      const assetsDir = path.join(jobDir, "assets");
      await fs.mkdir(assetsDir, { recursive: true });

      const inPdf = path.join(jobDir, "in.pdf");
      const jsonPath = path.join(jobDir, "payload.json");
      const outPdf = path.join(jobDir, "out.pdf");

      try {
        const { assets, ...jsonPayload } = payload;
        await fs.writeFile(inPdf, pdfBuffer);
        await fs.writeFile(jsonPath, JSON.stringify(jsonPayload), "utf-8");

        if (assets) {
          for (const [name, buf] of Object.entries(assets)) {
            if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
              throw new BadRequestException("Invalid asset filename");
            }
            await fs.writeFile(path.join(assetsDir, name), buf);
          }
        }

        const out = await this.execPython("apply_edits.py", [
          inPdf,
          jsonPath,
          outPdf,
          assetsDir,
        ]);
        const meta = JSON.parse(out);
        const pdfBytes = await fs.readFile(outPdf);
        return { pdfBytes, audit: meta.audit || [] };
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        if (
          err.message?.includes("ValueError") ||
          err.message?.includes("FileDataError") ||
          err.message?.includes("password-protected")
        ) {
          throw new BadRequestException(
            `Invalid edit payload or PDF: ${err.message}`,
          );
        }
        throw new InternalServerErrorException(
          `PDF edit failed: ${err.message}`,
        );
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }
}

import { BadRequestException } from "@nestjs/common";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EngineService } from "./engine.service";

describe("EngineService (PyMuPDF surgical text & image editing)", () => {
  const engine = new EngineService();
  const rootDir = path.resolve(__dirname, "..", "..");
  const venvPy = path.join(rootDir, ".venv", "bin", "python3");
  const pyBin = fs.existsSync(venvPy) ? venvPy : "python3";

  let tmpPdf: string;
  let pngAssetBuf: Buffer;
  let replacePngBuf: Buffer;

  beforeAll(() => {
    tmpPdf = path.join(os.tmpdir(), `spec_fixture_${Date.now()}.pdf`);
    const pngTmp = path.join(os.tmpdir(), `spec_img1_${Date.now()}.png`);
    const repTmp = path.join(os.tmpdir(), `spec_img2_${Date.now()}.png`);

    const genScript = `
import pymupdf, os, sys
# Create two tiny valid PNG images via PyMuPDF Pixmap
pm1 = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 40, 20), 0)
pm1.set_rect(pm1.irect, (200, 50, 50))
pm1.save(sys.argv[2])

pm2 = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 40, 20), 0)
pm2.set_rect(pm2.irect, (30, 160, 70))
pm2.save(sys.argv[3])

doc = pymupdf.open()
page = doc.new_page(width=400, height=250)

# Colored background box + border behind text
bg = pymupdf.Rect(30, 30, 350, 90)
page.draw_rect(bg, color=(0.1, 0.2, 0.5), fill=(0.9, 0.94, 0.98), width=1.5)

font_path = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
font = pymupdf.Font(fontfile=font_path) if os.path.exists(font_path) else pymupdf.Font("hebo")
tw = pymupdf.TextWriter(page.rect)
tw.append(pymupdf.Point(45, 65), "Invoice 100", font=font, fontsize=16)
tw.write_text(page, color=(0.8, 0.13, 0.0))

# Existing embedded image on page
page.insert_image(pymupdf.Rect(45, 110, 125, 150), filename=sys.argv[2])

try:
    doc.subset_fonts()
except Exception:
    pass
doc.save(sys.argv[1], garbage=4, deflate=True)
`;
    execFileSync(pyBin, ["-c", genScript, tmpPdf, pngTmp, repTmp]);
    pngAssetBuf = fs.readFileSync(pngTmp);
    replacePngBuf = fs.readFileSync(repTmp);
    fs.unlinkSync(pngTmp);
    fs.unlinkSync(repTmp);
  });

  afterAll(() => {
    if (fs.existsSync(tmpPdf)) fs.unlinkSync(tmpPdf);
  });

  it("replaces text without whiteout, replaces existing image, and embeds signature/draw overlays", async () => {
    const inputBuf = fs.readFileSync(tmpPdf);
    const extracted = await engine.extractSpans(inputBuf);
    expect(extracted.pageCount).toBe(1);

    const span = extracted.pages[0].spans.find((s: any) =>
      s.text.includes("Invoice 100"),
    );
    expect(span).toBeDefined();
    expect(span.size).toBeCloseTo(16, 1);
    expect(span.colorHex).toBe("#cc2100");
    expect(extracted.pages[0].images).toHaveLength(1);

    const origImg = extracted.pages[0].images[0];

    const { pdfBytes, audit } = await engine.applyEdits(inputBuf, {
      edits: [
        {
          page: 0,
          originalBbox: span.bbox,
          originalOrigin: span.origin,
          newText: "Payment €999",
          fontName: span.font,
          fontSize: span.size,
          color: span.colorHex,
          flags: span.flags,
          dir: span.dir,
          mode: "span",
        },
        {
          page: 0,
          mode: "image-replace",
          originalBbox: origImg.bbox,
          targetBbox: [45, 110, 145, 160],
          imageFile: "replaced.png",
        },
      ],
      overlays: [
        {
          page: 0,
          annotations: [
            {
              type: "signature",
              x: 200,
              y: 120,
              w: 80,
              h: 40,
              imageFile: "sig.png",
            },
            {
              type: "highlight",
              x: 45,
              y: 180,
              w: 100,
              h: 16,
              color: "#ffff00",
              opacity: 0.35,
            },
            {
              type: "draw",
              color: "#0055aa",
              strokeWidth: 2,
              points: [
                { x: 200, y: 190 },
                { x: 260, y: 205 },
              ],
            },
          ],
        },
      ],
      assets: {
        "replaced.png": replacePngBuf,
        "sig.png": pngAssetBuf,
      },
    });

    expect(audit).toHaveLength(2);
    expect(audit[0].action).toBe("replaced");
    expect(audit[1].action).toBe("image-replaced");

    const after = await engine.extractSpans(pdfBytes);
    const allText = after.pages[0].spans.map((s: any) => s.text).join(" ");
    expect(allText).not.toContain("Invoice");
    expect(allText).toContain("Payment €999");

    // 1 replaced image + 1 overlay signature image = 2 images
    expect(after.pages[0].images).toHaveLength(2);

    const newSpan = after.pages[0].spans.find((s: any) =>
      s.text.includes("Payment €999"),
    );
    expect(newSpan).toBeDefined();
    expect(newSpan.size).toBeCloseTo(16, 1);
    expect(newSpan.colorHex).toBe("#cc2100");
    expect(newSpan.origin[0]).toBeCloseTo(span.origin[0], 0);
    expect(newSpan.origin[1]).toBeCloseTo(span.origin[1], 0);

    // Pixel check: light-blue background inside box untouched (no whiteout)
    const outTmp = path.join(os.tmpdir(), `spec_out_${Date.now()}.pdf`);
    fs.writeFileSync(outTmp, pdfBytes);
    try {
      const pxOut = execFileSync(pyBin, [
        "-c",
        `import pymupdf, sys; d=pymupdf.open(sys.argv[1]); pm=d[0].get_pixmap(); print(*pm.pixel(36, 40)[:3])`,
        outTmp,
      ])
        .toString()
        .trim()
        .split(" ")
        .map(Number);
      expect(pxOut[2]).toBeGreaterThan(pxOut[0] + 10);
    } finally {
      if (fs.existsSync(outTmp)) fs.unlinkSync(outTmp);
    }
  });

  it("rejects path traversal in asset filenames and malformed coordinates", async () => {
    const inputBuf = fs.readFileSync(tmpPdf);

    await expect(
      engine.applyEdits(inputBuf, {
        edits: [],
        overlays: [
          {
            page: 0,
            annotations: [
              {
                type: "signature",
                x: 10,
                y: 10,
                w: 50,
                h: 20,
                imageFile: "../etc/passwd",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      engine.applyEdits(inputBuf, {
        edits: [
          {
            page: 99,
            originalBbox: [10, 10, 50, 30],
            originalOrigin: [10, 25],
            newText: "Test",
          },
        ],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("extracts frontend structure with relative image src, decodes inline base64 images, and applies spacing/password", async () => {
    const health = await engine.checkHealth();
    expect(health.ok).toBe(true);
    expect(health.engine).toBe("pymupdf");
    expect(health.version).toBeTruthy();

    const inputBuf = fs.readFileSync(tmpPdf);
    const structure = await engine.extractStructure(inputBuf);
    expect(structure.metadata.number_of_pages).toBe(1);
    expect(Array.isArray(structure.fonts)).toBe(true);
    expect(structure.fonts.length).toBeGreaterThan(0);

    const pg = structure.pages[0];
    expect(pg.pageNumber).toBe(1);
    expect(pg.textElements.length).toBeGreaterThan(0);
    expect(pg.imageElements).toHaveLength(1);
    const imgEl = pg.imageElements[0];
    expect(imgEl.src).toMatch(/^(xref_\d+|page1_img0)\.(png|jpg)$/);
    expect(imgEl.src).not.toContain("/editor/asset/");

    const extractedImg = await engine.extractEmbeddedImage(inputBuf, imgEl.src);
    expect(extractedImg.contentType).toBe("image/png");
    expect(extractedImg.buffer.subarray(0, 4).toString("hex")).toBe("89504e47");

    const inlineSig = `data:image/png;base64,${pngAssetBuf.toString("base64")}`;
    const inlineRep = `data:image/png;base64,${replacePngBuf.toString("base64")}`;
    const textEl = pg.textElements[0];

    const { pdfBytes, audit } = await engine.applyEdits(inputBuf, {
      edits: [
        {
          page: 0,
          mode: "line",
          originalBbox: [
            textEl.left,
            textEl.top,
            textEl.left + textEl.width,
            textEl.top + textEl.height,
          ],
          targetBbox: [
            textEl.left,
            textEl.top,
            textEl.left + textEl.width + 40,
            textEl.top + textEl.height,
          ],
          newText: "Signed OK",
          fontId: textEl.fontId,
          fontWeight: textEl.fontWeight,
          fontStyle: textEl.fontStyle,
          fontSize: textEl.fontSize,
          color: textEl.color,
          letterSpacing: 1.2,
          rotation: 0,
          coordSystem: "top-left",
        },
        {
          page: 0,
          mode: "image-replace",
          type: "image",
          originalBbox: [
            imgEl.left,
            imgEl.top,
            imgEl.left + imgEl.width,
            imgEl.top + imgEl.height,
          ],
          targetBbox: [
            imgEl.left,
            imgEl.top,
            imgEl.left + imgEl.width,
            imgEl.top + imgEl.height,
          ],
          imageSrc: inlineRep,
          coordSystem: "top-left",
        },
      ],
      overlays: [
        {
          page: 0,
          annotations: [
            {
              type: "signature",
              x: 200,
              y: 20,
              w: 80,
              h: 35,
              imageData: inlineSig,
              coordSystem: "bottom-left",
            },
          ],
        },
      ],
      password: "open-sesame",
    });

    expect(audit[0].action).toBe("replaced");
    expect(audit[1].action).toBe("image-replaced");

    const checkOut = execFileSync(
      pyBin,
      [
        "-c",
        `
import pymupdf, sys
doc = pymupdf.open(stream=sys.stdin.buffer.read(), filetype="pdf")
assert doc.needs_pass
assert doc.authenticate("open-sesame")
p = doc[0]
txt = p.get_text().replace("\\u00a0", " ")
print(f"{'Signed OK' in txt}|{'Invoice' in txt}|{len(p.get_image_info())}")
`,
      ],
      { input: pdfBytes },
    )
      .toString()
      .trim()
      .split("|");

    expect(checkOut[0]).toBe("True");
    expect(checkOut[1]).toBe("False");
    expect(Number(checkOut[2])).toBe(2);
  });

  it("locks baseline origin across targetBbox edits, preserves tight neighbor lines, links, opacity, rotation, paragraph leading, and repairs subset fonts for web", async () => {
    const richTmp = path.join(os.tmpdir(), `spec_fidelity_${Date.now()}.pdf`);
    execFileSync(pyBin, [
      "-c",
      `
import os, sys, pymupdf
doc = pymupdf.open()
p0 = doc.new_page(width=500, height=350)
fp = "/System/Library/Fonts/Supplemental/Arial.ttf"
font = pymupdf.Font(fontfile=fp) if os.path.exists(fp) else pymupdf.Font("helv")

tw = pymupdf.TextWriter(p0.rect)
tw.append(pymupdf.Point(20, 40), "gpy Tight Line 1", font=font, fontsize=12)
tw.append(pymupdf.Point(20, 50), "Tight Line 2 Intact", font=font, fontsize=12)
tw.append(pymupdf.Point(20, 90), "Invoice #100", font=font, fontsize=12)
tw.write_text(p0, color=(0, 0, 0))

tw_op = pymupdf.TextWriter(p0.rect)
tw_op.append(pymupdf.Point(20, 140), "Watermark", font=font, fontsize=14)
tw_op.write_text(p0, color=(0, 0, 0), opacity=0.3)

tw_rot = pymupdf.TextWriter(p0.rect)
pt_rot = pymupdf.Point(400, 180)
tw_rot.append(pt_rot, "VERTICAL", font=font, fontsize=12)
tw_rot.write_text(p0, color=(0, 0, 0), morph=(pt_rot, pymupdf.Matrix(0, -1, 1, 0, 0, 0)))

p0.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(20, 78, 95, 93), "uri": "https://example.com"})

p1 = doc.new_page(width=400, height=300)
tw1 = pymupdf.TextWriter(p1.rect)
tw1.append(pymupdf.Point(50, 50), "Para line one", font=font, fontsize=12)
tw1.append(pymupdf.Point(50, 74), "Para line two", font=font, fontsize=12)
tw1.write_text(p1, color=(0, 0, 0))

doc.subset_fonts()
doc.save(sys.argv[1], garbage=4, deflate=True)
`,
      richTmp,
    ]);

    try {
      const pdfBuf = fs.readFileSync(richTmp);
      const structure = await engine.extractStructure(pdfBuf);
      const els0 = structure.pages[0].textElements;
      const para1 = structure.pages[1].paragraphElements[0];

      expect(structure.fonts[0].cssFamily).toBe(`pdf_${structure.fonts[0].id}`);
      expect(para1.lineHeight).toBeCloseTo(2.0, 1);
      expect(para1.fontFamily).toBeTruthy();

      const extractedFont = await engine.extractEmbeddedFont(
        pdfBuf,
        structure.fonts[0].id,
      );
      expect(["font/ttf", "font/otf"]).toContain(extractedFont.contentType);
      expect(extractedFont.buffer.length).toBeGreaterThan(200);

      await expect(
        engine.extractEmbeddedFont(pdfBuf, "../bad_font"),
      ).rejects.toThrow(BadRequestException);

      const mkEdit = (el: any, page: number, newText: string, extra?: any) => ({
        page,
        mode: "line",
        originalBbox: [el.left, el.top, el.left + el.width, el.top + el.height],
        targetBbox: [
          el.left,
          el.top,
          el.left + el.width + 20,
          el.top + el.height,
        ],
        newText,
        fontId: el.fontId,
        fontName: el.fontName,
        fontFamily: el.fontFamily,
        fontSize: el.fontSize,
        color: el.color,
        opacity: el.opacity,
        flags: el.flags ?? 0,
        dir: el.dir ?? [1, 0],
        rotation: el.rotation ?? 0,
        originalOrigin: el.origin,
        coordSystem: "top-left",
        ...extra,
      });

      const { pdfBytes, audit } = await engine.applyEdits(pdfBuf, {
        edits: [
          mkEdit(els0[0], 0, "Edited Tight 1"),
          mkEdit(els0[2], 0, "Invoice #999Z"),
          mkEdit(els0[3], 0, "Watermark New"),
          mkEdit(els0[4], 0, "VERTICAL NEW"),
          mkEdit(
            para1,
            1,
            "Para edited text wrapping across multiple lines without losing overflow words",
            {
              mode: "paragraph",
              lineHeight: para1.lineHeight,
              textAlign: "left",
              originalOrigin: para1.lines[0].origin,
              originalLines: para1.lines.map((l: any) => [
                l.left,
                l.top,
                l.left + l.width,
                l.top + l.height,
              ]),
            },
          ),
        ],
      });

      expect(audit.every((a) => a.action === "replaced")).toBe(true);

      const after = await engine.extractStructure(pdfBytes);
      const out0 = after.pages[0].textElements;
      const tight2 = out0.find((e: any) =>
        e.text.includes("Tight Line 2 Intact"),
      );
      expect(tight2).toBeDefined();
      expect(tight2.origin[1]).toBeCloseTo(50, 1);

      const inv = out0.find((e: any) => e.text.includes("Invoice #999Z"));
      expect(inv).toBeDefined();
      expect(inv.origin[1]).toBeCloseTo(90, 1);

      const wm = out0.find((e: any) => e.text.includes("Watermark New"));
      expect(wm).toBeDefined();
      expect(wm.opacity).toBeCloseTo(0.3, 1);

      const rot = out0.find((e: any) => e.text.includes("VERTICAL NEW"));
      expect(rot).toBeDefined();
      expect(rot.rotation).toBeCloseTo(90, 1);
      expect(rot.origin[0]).toBeCloseTo(400, 1);
      expect(rot.origin[1]).toBeCloseTo(180, 1);

      const out1Text = after.pages[1].textElements
        .map((e: any) => e.text)
        .join(" ");
      expect(out1Text).toContain("overflow words");
      expect(after.pages[1].textElements[0].left).toBeCloseTo(50, 1);
      expect(
        after.pages[1].textElements[1].origin[1] -
          after.pages[1].textElements[0].origin[1],
      ).toBeCloseTo(24, 1);

      const linkCount = Number(
        execFileSync(
          pyBin,
          [
            "-c",
            "import pymupdf, sys; d=pymupdf.open(stream=sys.stdin.buffer.read(), filetype='pdf'); print(len(d[0].get_links()))",
          ],
          { input: pdfBytes },
        )
          .toString()
          .trim(),
      );
      expect(linkCount).toBe(1);
    } finally {
      if (fs.existsSync(richTmp)) fs.unlinkSync(richTmp);
    }
  });

  it("matches MuPDF-truncated >31-char embedded font names to their xref and preserves embedded font on export", async () => {
    const longTmp = path.join(os.tmpdir(), `spec_longfont_${Date.now()}.pdf`);
    execFileSync(pyBin, [
      "-c",
      `
import os, sys, pymupdf
doc = pymupdf.open()
p = doc.new_page(width=400, height=200)
fp = "/System/Library/Fonts/Supplemental/Arial.ttf"
font = pymupdf.Font(fontfile=fp) if os.path.exists(fp) else pymupdf.Font("helv")
tw = pymupdf.TextWriter(p.rect)
tw.append(pymupdf.Point(40, 60), "Work Experience Education", font=font, fontsize=16.5)
tw.write_text(p, color=(0, 0, 0))
doc.subset_fonts()
# Rename the BaseFont to a >31-char subset name so MuPDF rawdict truncates sp["font"]
xref = p.get_fonts(full=True)[0][0]
doc.xref_set_key(xref, "BaseFont", "/AAAAAA+LongCustomSerifPrint-Regular")
df = doc.xref_get_key(xref, "DescendantFonts")
if df[0] == "array":
    dx = int(df[1].strip("[] ").split()[0])
    doc.xref_set_key(dx, "BaseFont", "/AAAAAA+LongCustomSerifPrint-Regular")
doc.save(sys.argv[1], garbage=4, deflate=True)
`,
      longTmp,
    ]);

    try {
      const pdfBuf = fs.readFileSync(longTmp);
      const structure = await engine.extractStructure(pdfBuf);
      expect(structure.fonts[0].id).toMatch(/^xref_\d+$/);
      expect(structure.fonts[0].isEmbedded).toBe(true);
      expect(structure.fonts[0].name).toBe("LongCustomSerifPrint-Regular");

      const el = structure.pages[0].textElements[0];
      expect(el.fontId).toBe(structure.fonts[0].id);
      expect(el.letterSpacing).toBe(0);

      const { audit, pdfBytes } = await engine.applyEdits(pdfBuf, {
        edits: [
          {
            page: 0,
            mode: "line",
            originalBbox: [
              el.left,
              el.top,
              el.left + el.width,
              el.top + el.height,
            ],
            targetBbox: [
              el.left,
              el.top,
              el.left + el.width + 10,
              el.top + el.height,
            ],
            newText: "Work Experiences",
            fontId: el.fontId,
            fontName: el.fontName,
            fontFamily: el.fontFamily,
            fontSize: el.fontSize,
            color: el.color,
            opacity: el.opacity,
            flags: el.flags,
            dir: el.dir,
            rotation: el.rotation,
            originalOrigin: el.origin,
            coordSystem: "top-left",
          },
        ],
      });

      expect(audit[0].fontSource).toBe("embedded:LongCustomSerifPrint-Regular");
      const after = await engine.extractStructure(pdfBytes);
      expect(after.pages[0].textElements[0].origin[1]).toBeCloseTo(60, 1);
    } finally {
      if (fs.existsSync(longTmp)) fs.unlinkSync(longTmp);
    }
  });
});

const { v4 } = require("uuid");
const {
  createdDate,
  trashFile,
  writeToServerDocuments,
  preserveOriginalFile,
} = require("../../../utils/files");
const { tokenizeString } = require("../../../utils/tokenizer");
const { default: slugify } = require("slugify");
const PDFLoader = require("./PDFLoader");
const OCRLoader = require("../../../utils/OCRLoader");

async function asPdf(args = {}) {
  const { fullFilePath = "", filename = "", options = {} } = args;

  try {
    return await processPdf(args);
  } catch (error) {
    const reason = error?.message || `Failed to process ${filename}.`;
    if (!options.absolutePath) {
      try {
        trashFile(fullFilePath);
      } catch {}
    }

    console.error(`[asPDF] Failed to process ${filename}: ${reason}`);
    return {
      success: false,
      reason,
      documents: [],
    };
  }
}

async function processPdf({
  fullFilePath = "",
  filename = "",
  options = {},
  metadata = {},
}) {
  const pdfLoader = new PDFLoader(fullFilePath, {
    splitPages: true,
  });

  console.log(`\n-- Starting extraction for ${filename} --`);
  const extractStart = Date.now();
  const pageContent = [];
  const textDocs = await pdfLoader.load();
  console.log(
    `  ✓ Text extraction: ${textDocs.length} pages from ${
      pdfLoader.filePath
    } [${((Date.now() - extractStart) / 1000).toFixed(1)}s]`
  );

  // Build per-page text map from direct extraction
  const textByPage = new Map();
  for (const doc of textDocs) {
    const pg = doc.metadata?.loc?.pageNumber;
    if (pg) textByPage.set(pg, doc.pageContent || "");
  }

  // Full-page OCR captures screenshots and workflow diagrams that the text
  // layer misses. It is expensive (150-DPI render + Tesseract per page), so
  // skip it when direct extraction produced high-quality, high-volume text.
  // `PDF_ALWAYS_OCR=true` forces the old behavior for screenshot-heavy corpora.
  const MIN_TEXT_CHARS = 100;
  const quality = pdfLoader.extractionQuality;
  const forceOcr = process.env.PDF_ALWAYS_OCR === "true";
  const skipOcr =
    !forceOcr &&
    quality !== null &&
    quality.score >= 0.4 &&
    quality.charCount >= MIN_TEXT_CHARS &&
    textDocs.length > 0;

  const ocrLoader = new OCRLoader({ targetLanguages: options?.ocr?.langList });
  const ocrByPage = new Map();
  if (skipOcr) {
    console.log(
      `  ✓ OCR: skipped (quality ${quality.score.toFixed(2)}, ` +
        `${quality.charCount} chars, ${quality.pages} pages)`
    );
  } else {
    // Always run full-page OCR to capture screenshots and workflow diagrams
    const ocrStart = Date.now();
    const result = await ocrLoader.fullPageOCRPdf(fullFilePath);
    for (const [page, text] of result.entries()) ocrByPage.set(page, text);
    console.log(
      `  ✓ OCR: ${ocrByPage.size} pages [${(
        (Date.now() - ocrStart) /
        1000
      ).toFixed(1)}s]`
    );
  }
  const mergeStart = Date.now();

  // Merge: prefer direct text extraction; fall back to OCR for screenshot-heavy pages
  // If OCR captured 150+ more chars than text extraction, it likely found
  // screenshot/UI content embedded as images — combine both to preserve all info
  const OCR_SCREENSHOT_BONUS = 150;
  const allPages = new Set([...textByPage.keys(), ...ocrByPage.keys()]);

  if (allPages.size > 0) {
    for (const pg of [...allPages].sort((a, b) => a - b)) {
      console.log(`-- Parsing content from pg ${pg} --`);
      const text = textByPage.get(pg) || "";
      const ocr = ocrByPage.get(pg) || "";
      const chosen = (() => {
        if (text.length >= MIN_TEXT_CHARS)
          return ocr.length > text.length + OCR_SCREENSHOT_BONUS
            ? text + "\n\n" + ocr
            : text;
        return ocr || text;
      })();
      if (chosen.trim().length > 0) pageContent.push(chosen);
    }
    console.log(
      `  ✓ Merge: ${pageContent.length} pages with content [${(
        (Date.now() - mergeStart) /
        1000
      ).toFixed(1)}s]`
    );
  }

  // Last-resort fallback for fully-scanned PDFs with no extractable images
  if (pageContent.length === 0 && textDocs.length === 0) {
    console.log(
      `[asPDF] No content after merge for ${filename}. Attempting embedded-image OCR.`
    );
    const fallbackDocs = await ocrLoader.ocrPDF(fullFilePath);
    for (const doc of fallbackDocs) {
      if (doc.pageContent?.length) pageContent.push(doc.pageContent);
    }
  }

  if (!pageContent.length) {
    console.error(`[asPDF] Resulting text content was empty for ${filename}.`);
    if (!options.absolutePath) trashFile(fullFilePath);
    return {
      success: false,
      reason: `No text content found in ${filename}.`,
      documents: [],
    };
  }

  // Join pages with the form-feed separator (\f) so downstream consumers
  // (server TextSplitter page-aware chunking, suggest-metadata extractFirstPages)
  // can recover page boundaries. pdftotext emits \f per page and the PDFLoader
  // passes pages through individually; joining with "\f" restores that contract.
  const content = pageContent.join("\f");
  const docId = v4();
  // Preserve the original PDF before trashing the hotdir copy so it can be
  // served to users for download via the document-server agent tool.
  const originalFilePath = preserveOriginalFile({
    fullFilePath,
    filename,
    dataId: docId,
    options,
  });
  const data = {
    id: docId,
    url: "file://" + fullFilePath,
    title: metadata.title || filename,
    docAuthor:
      metadata.docAuthor ||
      textDocs[0]?.metadata?.pdf?.info?.Creator ||
      "no author found",
    description:
      metadata.description ||
      textDocs[0]?.metadata?.pdf?.info?.Title ||
      "No description found.",
    docSource: metadata.docSource || "pdf file uploaded by the user.",
    chunkSource: metadata.chunkSource || "",
    published: createdDate(fullFilePath),
    wordCount: content.split(" ").length,
    pageContent: content,
    token_count_estimate: tokenizeString(content),
    originalFilePath,
    documentType: metadata.documentType || "other",
    department: metadata.department || "",
    documentNumber: metadata.documentNumber || "",
    issueDate: metadata.issueDate || "",
    contentHash: metadata.contentHash || null,
  };

  const document = writeToServerDocuments({
    data,
    filename: `${slugify(filename)}-${data.id}`,
    options: { parseOnly: options.parseOnly },
  });
  if (!options.absolutePath) trashFile(fullFilePath);
  console.log(`[SUCCESS]: ${filename} converted & ready for embedding.\n`);
  return { success: true, reason: null, documents: [document] };
}

module.exports = asPdf;

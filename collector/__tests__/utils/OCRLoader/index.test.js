const { getOcrWorkerCount } = require("../../../utils/OCRLoader");

describe("getOcrWorkerCount", () => {
  afterEach(() => {
    delete process.env.PDF_OCR_MAX_WORKERS;
  });

  it("limits the default OCR concurrency for memory safety", () => {
    expect(getOcrWorkerCount({ cpuCount: 8 })).toBe(2);
  });

  it("honors a configured worker count within safe bounds", () => {
    process.env.PDF_OCR_MAX_WORKERS = "3";
    expect(getOcrWorkerCount({ cpuCount: 8 })).toBe(3);
  });
});

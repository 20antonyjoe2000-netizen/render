const mockTrashFile = jest.fn();

jest.mock("../../../../utils/files", () => ({
  createdDate: jest.fn(),
  preserveOriginalFile: jest.fn(),
  trashFile: mockTrashFile,
  writeToServerDocuments: jest.fn(),
}));
jest.mock("../../../../utils/tokenizer", () => ({
  tokenizeString: jest.fn(),
}));
jest.mock("../../../../utils/OCRLoader", () => jest.fn());
jest.mock("../../../../processSingleFile/convert/asPDF/PDFLoader", () =>
  jest.fn().mockImplementation(() => ({
    load: jest.fn().mockRejectedValue(new Error("invalid PDF")),
  }))
);

const asPdf = require("../../../../processSingleFile/convert/asPDF");

describe("asPdf", () => {
  beforeEach(() => mockTrashFile.mockClear());

  it("contains extraction failures to the uploaded file", async () => {
    const result = await asPdf({
      fullFilePath: "/tmp/broken.pdf",
      filename: "broken.pdf",
      options: {},
      metadata: {},
    });

    expect(result).toEqual({
      success: false,
      reason: "invalid PDF",
      documents: [],
    });
    expect(mockTrashFile).toHaveBeenCalledWith("/tmp/broken.pdf");
  });
});

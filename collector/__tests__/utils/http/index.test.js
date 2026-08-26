const { getCollectorHost } = require("../../../utils/http");

describe("getCollectorHost", () => {
  it("binds the collector to loopback by default", () => {
    expect(getCollectorHost()).toBe("127.0.0.1");
  });
});

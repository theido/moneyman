import { parseJsoncConfig } from "./jsonc";

describe("parseJsoncConfig", () => {
  it("resolves environment placeholders in nested config values", () => {
    process.env.MONEYMAN_TEST_PASSWORD = "test-secret";
    try {
      const config = parseJsoncConfig(`{
        "accounts": [{"companyId": "visaCal", "password": "${"${MONEYMAN_TEST_PASSWORD}"}"}],
        "storage": {"localJson": {"enabled": true}}
      }`);

      expect(config.accounts).toEqual([
        { companyId: "visaCal", password: "test-secret" },
      ]);
    } finally {
      delete process.env.MONEYMAN_TEST_PASSWORD;
    }
  });

  it("rejects an unset environment placeholder", () => {
    delete process.env.MONEYMAN_TEST_MISSING;
    expect(() =>
      parseJsoncConfig('{"password":"${MONEYMAN_TEST_MISSING}"}'),
    ).toThrow("MONEYMAN_TEST_MISSING");
  });
});

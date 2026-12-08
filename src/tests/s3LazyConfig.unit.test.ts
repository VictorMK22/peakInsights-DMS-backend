// ERR-1026 / ERR-1027: the S3 client used to be built at import time, before
// dotenv had loaded .env, so it captured undefined credentials and every
// presign failed with "Resolved credential object is not valid".

const VARS = ["AWS_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  jest.resetModules();
  for (const k of VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const setEnv = () => {
  process.env.AWS_REGION = "us-east-1";
  process.env.S3_ACCESS_KEY = "AKIATESTKEY";
  process.env.S3_SECRET_KEY = "test-secret";
  process.env.S3_BUCKET = "test-bucket";
};

describe("s3Storage configuration", () => {
  it("picks up env vars set AFTER the module was imported", async () => {
    const storage = await import("../services/s3Storage"); // env still empty
    setEnv(); // ...as dotenv would, later
    const url = await storage.getSignedFileUrl("abc.pdf", { expiresInSeconds: 60 });
    expect(url).toContain("test-bucket");
    expect(url).toContain("X-Amz-Credential=AKIATESTKEY");
  });

  it("fails with a clear, 503-mapped error when not configured", async () => {
    const storage = await import("../services/s3Storage");
    process.env.AWS_REGION = "us-east-1";
    process.env.S3_BUCKET = "test-bucket";
    await expect(
      storage.getSignedFileUrl("abc.pdf", { expiresInSeconds: 60 }),
    ).rejects.toMatchObject({
      name: "S3NotConfiguredError",
      statusCode: 503,
      message: expect.stringContaining("S3_ACCESS_KEY, S3_SECRET_KEY"),
    });
    expect(storage.isS3Configured()).toBe(false);
  });
});
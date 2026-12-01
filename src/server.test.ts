import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";

const ZONE_URL = "https://test.keycard.cloud";
const CLIENT_ID = "greendale-client";
const CLIENT_SECRET = "pop-pop";
const SNOWFLAKE_URL = "https://xy12345.us-east-1.snowflakecomputing.com";
const TEST_KID = "test-key-1";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = {
  ...publicKey.export({ format: "jwk" }),
  kid: TEST_KID,
  alg: "RS256",
  use: "sig",
};

function signTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: TEST_KID }),
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function setRequiredEnv(): void {
  process.env.KEYCARD_ZONE_URL = ZONE_URL;
  process.env.KEYCARD_CLIENT_ID = CLIENT_ID;
  process.env.KEYCARD_CLIENT_SECRET = CLIENT_SECRET;
  process.env.SNOWFLAKE_ACCOUNT_URL = SNOWFLAKE_URL;
}

describe("server env validation", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("exits with error listing missing required env vars", async () => {
    process.env = { ...originalEnv };
    delete process.env.KEYCARD_ZONE_URL;
    delete process.env.KEYCARD_CLIENT_ID;
    delete process.env.KEYCARD_CLIENT_SECRET;
    delete process.env.SNOWFLAKE_ACCOUNT_URL;

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(async () => {
      const mod = await import("./server.js");
      mod.createApp();
    }).rejects.toThrow("process.exit called");

    const errorMessage = errorSpy.mock.calls[0][0] as string;
    expect(errorMessage).toContain("KEYCARD_ZONE_URL");
    expect(errorMessage).toContain("KEYCARD_CLIENT_ID");
    expect(errorMessage).toContain("KEYCARD_CLIENT_SECRET");
    expect(errorMessage).toContain("SNOWFLAKE_ACCOUNT_URL");

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("exits when only some env vars are missing", async () => {
    process.env = {
      ...originalEnv,
      KEYCARD_ZONE_URL: "https://test.keycard.cloud",
      KEYCARD_CLIENT_ID: "some-id",
    };
    delete process.env.KEYCARD_CLIENT_SECRET;
    delete process.env.SNOWFLAKE_ACCOUNT_URL;

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(async () => {
      const mod = await import("./server.js");
      mod.createApp();
    }).rejects.toThrow("process.exit called");

    const errorMessage = errorSpy.mock.calls[0][0] as string;
    expect(errorMessage).toContain("KEYCARD_CLIENT_SECRET");
    expect(errorMessage).toContain("SNOWFLAKE_ACCOUNT_URL");
    expect(errorMessage).not.toContain("KEYCARD_ZONE_URL");
    expect(errorMessage).not.toContain("KEYCARD_CLIENT_ID");

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("creates app when all required env vars are present", async () => {
    process.env = { ...originalEnv };
    setRequiredEnv();

    const mod = await import("./server.js");
    const app = mod.createApp();
    expect(app).toBeDefined();
    expect(typeof app.listen).toBe("function");
  });
});

describe("health endpoint", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    setRequiredEnv();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns { status: ok } without auth", async () => {
    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("/mcp endpoint", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    setRequiredEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = originalEnv;
  });

  it("serves OAuth protected resource metadata without auth", async () => {
    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app).get("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      resource: "http://localhost:3100/",
      authorization_servers: [ZONE_URL],
      scopes_supported: ["mcp:tools"],
    });
  });

  it("uses PORT in the default protected resource identifier", async () => {
    process.env.PORT = "8080";
    delete process.env.MCP_RESOURCE_IDENTIFIER;

    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app).get("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    expect(res.body.resource).toBe("http://localhost:8080/");
  });

  it("handles GET via transport (no SSE in stateless mode)", async () => {
    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app).get("/mcp");
    // Transport returns 406 (Not Acceptable) - no SSE stream in stateless mode
    expect(res.status).toBe(406);
  });

  it("handles DELETE via transport (no-op in stateless mode)", async () => {
    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app).delete("/mcp");
    // Transport accepts DELETE as a session teardown no-op
    expect(res.status).toBe(200);
  });

  it("rejects POST without bearer token with 401", async () => {
    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app)
      .post("/mcp")
      .send({ jsonrpc: "2.0", method: "initialize", id: 1 });

    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain("Bearer");
  });

  it("rejects POST with valid JWT missing mcp:tools scope with 403", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === `${ZONE_URL}/.well-known/oauth-authorization-server`) {
          return new Response(
            JSON.stringify({
              issuer: ZONE_URL,
              jwks_uri: `${ZONE_URL}/jwks`,
              token_endpoint: `${ZONE_URL}/oauth/token`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === `${ZONE_URL}/jwks`) {
          return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const token = signTestJwt({
      iss: ZONE_URL,
      sub: "user-123",
      aud: "http://localhost:3100/",
      client_id: "claude-code",
      scope: "other:scope",
      iat: now,
      exp: now + 300,
    });

    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", method: "initialize", id: 1 });

    expect(res.status).toBe(403);
    expect(res.headers["www-authenticate"]).toContain("insufficient_scope");
  });

  it("verifies bearer token, exchanges it for Snowflake token, and runs tool call", async () => {
    let tokenExchangeHeaders: Record<string, string> | undefined;
    let tokenExchangeParams: URLSearchParams | undefined;
    let snowflakeAuthHeader: string | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${ZONE_URL}/.well-known/oauth-authorization-server`) {
          return new Response(
            JSON.stringify({
              issuer: ZONE_URL,
              jwks_uri: `${ZONE_URL}/jwks`,
              token_endpoint: `${ZONE_URL}/oauth/token`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === `${ZONE_URL}/jwks`) {
          return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url === `${ZONE_URL}/oauth/token`) {
          tokenExchangeHeaders = Object.fromEntries(
            new Headers(init?.headers).entries(),
          );
          tokenExchangeParams = new URLSearchParams(String(init?.body ?? ""));
          return new Response(
            JSON.stringify({
              access_token: "sf-exchanged-token",
              token_type: "Bearer",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === `${SNOWFLAKE_URL}/api/v2/statements`) {
          snowflakeAuthHeader = new Headers(init?.headers).get("authorization") ?? undefined;
          return new Response(
            JSON.stringify({
              resultSetMetaData: {
                numRows: 1,
                format: "jsonv2",
                rowType: [{ name: "NAME", type: "text" }],
              },
              data: [["Troy Barnes"]],
              code: "090001",
              message: "Statement executed successfully.",
              statementHandle: "handle-1",
              statementStatusUrl: "/api/v2/statements/handle-1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const subjectToken = signTestJwt({
      iss: ZONE_URL,
      sub: "user-123",
      aud: "http://localhost:3100/",
      client_id: "claude-code",
      scope: "mcp:tools",
      iat: now,
      exp: now + 300,
    });

    const mod = await import("./server.js");
    const app = mod.createApp();

    const res = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${subjectToken}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "snowflake_query",
          arguments: { statement: "SELECT NAME FROM STUDENTS LIMIT 1" },
        },
      });

    expect(res.status).toBe(200);
    const expectedBasic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
    expect(tokenExchangeHeaders?.authorization).toBe(expectedBasic);
    expect(tokenExchangeParams?.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:token-exchange",
    );
    expect(tokenExchangeParams?.get("subject_token")).toBe(subjectToken);
    expect(tokenExchangeParams?.get("resource")).toBe(SNOWFLAKE_URL);
    expect(tokenExchangeParams?.get("scope")).toBe("session:role:READONLY_ROLE");
    expect(snowflakeAuthHeader).toBe("Bearer sf-exchanged-token");
    expect(res.body.result.content[0].text).toContain("Troy Barnes");
  });
});

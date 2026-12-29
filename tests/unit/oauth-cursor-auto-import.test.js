import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access } from "fs/promises";
import { execFile } from "child_process";
import { GET } from "@/app/api/oauth/cursor/auto-import/route.js";

vi.mock("next/server", () => ({ NextResponse: Response }));
vi.mock("os", () => ({ homedir: () => "/fixture/home" }));
vi.mock("fs/promises", () => ({ access: vi.fn(), constants: { R_OK: 4 } }));
vi.mock("child_process", () => ({ execFile: vi.fn() }));

// The route loads SQLite via CommonJS. Keep its driver, the CLI and filesystem
// entirely synthetic so these checks never read a developer's desktop profile.
const require = createRequire(import.meta.url);
const driver = require.resolve("better-sqlite3");
const originalDriver = require.cache[driver];
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const setPlatform = (value) => Object.defineProperty(process, "platform", { ...platform, value });
const close = vi.fn();
const rows = new Map();
class FixtureDatabase {
  prepare() {
    return { get: (key) => rows.has(key) ? { value: rows.get(key) } : undefined };
  }
  close = close;
}

beforeEach(() => {
  vi.resetAllMocks();
  rows.clear();
  setPlatform("darwin");
  vi.stubEnv("APPDATA", "/fixture/appdata");
  vi.stubEnv("LOCALAPPDATA", "/fixture/local");
  require.cache[driver] = { loaded: true, exports: FixtureDatabase };
  access.mockRejectedValue(new Error("ENOENT"));
  execFile.mockImplementation((...args) => args.at(-1)(new Error("command unavailable")));
});

afterEach(() => {
  if (originalDriver) require.cache[driver] = originalDriver;
  else delete require.cache[driver];
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
});

describe("GET /api/oauth/cursor/auto-import", () => {
  it.each(["darwin", "linux", "win32", "freebsd"])("reports checked locations for a missing database on %s", async (os) => {
    setPlatform(os);
    const response = await GET();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.found).toBe(false);
    expect(body.error).toMatch(/database not found/i);
    expect(access.mock.calls.length).toBeGreaterThan(1);
    for (const [path] of access.mock.calls) expect(body.error).toContain(path);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("skips leftover Linux configuration when the application is missing", async () => {
    setPlatform("linux");
    access.mockResolvedValueOnce();
    expect(await (await GET()).json()).toMatchObject({ found: false, error: expect.stringMatching(/not appear to be installed/) });
    expect(close).not.toHaveBeenCalled();
  });

  it("offers manual input when neither storage driver is available", async () => {
    access.mockResolvedValueOnce();
    require.cache[driver].exports = class { constructor() { throw new Error("unavailable"); } };
    const body = await (await GET()).json();
    expect(body).toEqual({ found: false, windowsManual: true, dbPath: access.mock.calls[0][0] });
    expect(execFile).toHaveBeenCalled();
  });

  it("does not use unrelated entries or return partial data", async () => {
    access.mockResolvedValueOnce();
    rows.set("unrelated", "fixture");
    const body = await (await GET()).json();
    expect(body).toEqual({ found: false, windowsManual: true, dbPath: access.mock.calls[0][0] });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])("handles the existing synthetic fixture and closes storage (JSON=%s)", async (encoded) => {
    access.mockResolvedValueOnce();
    const value = (text) => encoded ? JSON.stringify(text) : text;
    rows.set("cursorAuth/accessToken", value("test-token"));
    rows.set("storage.serviceMachineId", value("test-machine-id"));
    const body = await (await GET()).json();
    expect(body).toEqual({ found: true, accessToken: "test-token", machineId: "test-machine-id" });
    expect(close).toHaveBeenCalledOnce();
    expect(execFile).not.toHaveBeenCalled();
  });
});

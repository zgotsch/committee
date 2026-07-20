import { describe, expect, it } from "vitest";
import { DevOptionsError, resolveDevOptions } from "./devOptions.js";

describe("development port options", () => {
  it("preserves the existing ports when no command-line options are supplied", () => {
    expect(resolveDevOptions([], {})).toEqual({ webPort: 5_173, apiPort: 3_000 });
    expect(resolveDevOptions([], { PORT: "4100" })).toEqual({
      webPort: 5_173,
      apiPort: 4_100,
    });
  });

  it("uses --port for the app and derives the adjacent API port", () => {
    expect(resolveDevOptions(["--port", "4100"], { PORT: "3000" })).toEqual({
      webPort: 4_100,
      apiPort: 4_101,
    });
    expect(resolveDevOptions(["--port=4200"], {})).toEqual({
      webPort: 4_200,
      apiPort: 4_201,
    });
  });

  it("allows the API port to be specified explicitly", () => {
    expect(
      resolveDevOptions(["--port", "4100", "--api-port=5100"], {}),
    ).toEqual({ webPort: 4_100, apiPort: 5_100 });
  });

  it.each([
    [["--port"], /requires a port number/],
    [["--port", "0"], /between 1 and 65535/],
    [["--port=abc"], /between 1 and 65535/],
    [["--port=65535"], /specify --api-port explicitly/],
    [["--port=4100", "--api-port=4100"], /must be different/],
    [["--wat"], /unknown argument/],
  ])("rejects invalid arguments: %j", (args, expected) => {
    expect(() => resolveDevOptions(args, {})).toThrowError(expected);
    expect(() => resolveDevOptions(args, {})).toThrowError(DevOptionsError);
  });
});

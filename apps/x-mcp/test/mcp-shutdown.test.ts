import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { ArgusXMCPServer } from "../src/mcp";
import { stub } from "./stub";
import type { Page } from "playwright";

/**
 * A client that goes away must not leave the server, or the headless browser it opened, running.
 * x-mcp#29: stdin ending kept the event loop alive through the open browser, so the process
 * reparented to pid 1 and held about 170 MB plus Chromium.
 */

const EXIT_WITHIN_MS = 3000;

function harness() {
  const input = new PassThrough();
  const output = new PassThrough();
  const browserClose = vi.fn(async () => {});
  const openSession = vi.fn(async () => ({
    page: stub<Page>({}),
    close: browserClose,
  }));
  const exit = vi.fn();

  const server = new ArgusXMCPServer({ input, output, openSession, exit });
  return { server, input, output, openSession, browserClose, exit };
}

function readFirstLine(output: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    output.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").split("\n")[0]));
  });
}

async function waitForExit(exit: ReturnType<typeof vi.fn>): Promise<void> {
  const deadline = Date.now() + EXIT_WITHIN_MS;
  while (exit.mock.calls.length === 0) {
    if (Date.now() > deadline) {
      throw new Error(`server did not exit within ${EXIT_WITHIN_MS} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function callToolThatOpensBrowser(input: PassThrough, output: PassThrough) {
  const reply = readFirstLine(output);
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "scrape_trending", arguments: {} },
    })}\n`
  );
  await reply;
}

describe("client disconnect", () => {
  it("closes the browser and exits when stdin ends after a call opened one", async () => {
    const { server, input, output, openSession, browserClose, exit } = harness();
    await server.start();

    await callToolThatOpensBrowser(input, output);
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();

    input.end();

    await waitForExit(exit);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits on SIGHUP, closing the browser the call opened", async () => {
    const { server, input, output, browserClose, exit } = harness();
    await server.start();

    await callToolThatOpensBrowser(input, output);

    process.emit("SIGHUP");

    await waitForExit(exit);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits once when stdin both ends and closes", async () => {
    const { server, input, output, browserClose, exit } = harness();
    await server.start();

    await callToolThatOpensBrowser(input, output);

    input.end();
    input.destroy();

    await waitForExit(exit);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits without opening a browser when no call was made", async () => {
    const { server, input, openSession, browserClose, exit } = harness();
    await server.start();

    input.end();

    await waitForExit(exit);
    expect(openSession).not.toHaveBeenCalled();
    expect(browserClose).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });
});

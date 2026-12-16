import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Engine, Job } from "../src/engine.js";
import { createApp } from "../src/app.js";

function createTestEngine(): Engine {
  let nextId = 0;
  const engine = {
    createJob: () => {
      const job: Job = {
        id: `job-${++nextId}`,
        url: "https://example.com/video",
        quality: "best",
        items: null,
        status: "queued",
        progress: null,
        stage: "Queued",
        title: null,
        error: null,
        files: [],
        createdAt: Date.now(),
        finishedAt: null,
      };
      return job;
    },
    info: async () => ({ title: "Test", site: "Test" }),
  };
  return engine as unknown as Engine;
}

async function withServer(
  accessKey: string,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createApp(createTestEngine(), { accessKey }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function jobRequest(baseUrl: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ url: "https://example.com/video", quality: "best" }),
  });
}

test("anonymous clients are limited to five new jobs per hour", async () => {
  await withServer("trusted-key", async (baseUrl) => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await jobRequest(baseUrl)).status, 201);
    }

    const limited = await jobRequest(baseUrl);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.match((await limited.json()).error, /wealthhajoh87@gmail\.com/);
  });
});

test("a valid access key bypasses the anonymous job limit", async () => {
  await withServer("trusted-key", async (baseUrl) => {
    for (let i = 0; i < 7; i++) {
      const response = await jobRequest(baseUrl, { "X-Access-Key": "trusted-key" });
      assert.equal(response.status, 201);
    }
  });
});

test("anonymous link lookups are limited to thirty per hour", async () => {
  await withServer("trusted-key", async (baseUrl) => {
    for (let i = 0; i < 30; i++) {
      const response = await fetch(`${baseUrl}/api/info`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/video" }),
      });
      assert.equal(response.status, 200);
    }

    const limited = await fetch(`${baseUrl}/api/info`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/video" }),
    });
    assert.equal(limited.status, 429);
  });
});

test("an incorrect supplied key is rejected", async () => {
  await withServer("trusted-key", async (baseUrl) => {
    const response = await jobRequest(baseUrl, { "X-Access-Key": "incorrect-key" });
    assert.equal(response.status, 401);
  });
});

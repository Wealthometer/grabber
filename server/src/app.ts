import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import cors from "cors";
import { ZipFile } from "yazl";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Engine, UserError, QUALITIES, type Job } from "./engine.js";

export interface AppOptions {
  /** Valid keys bypass anonymous API rate limits. */
  accessKey?: string | null;
  /** Folder with the built web app to serve (optional). */
  staticDir?: string | null;
  /** Comma separated list of allowed origins for CORS. Empty = allow all. */
  corsOrigins?: string | null;
}

const HOUR_MS = 60 * 60 * 1000;

function createIpRateLimiter(limit: number, windowMs: number, message: string): RequestHandler {
  const requests = new Map<string, number[]>();
  let requestCount = 0;

  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const recent = (requests.get(ip) ?? []).filter((at) => now - at < windowMs);

    if (recent.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({ error: message });
    }

    recent.push(now);
    requests.set(ip, recent);

    if (++requestCount % 256 === 0) {
      for (const [address, timestamps] of requests) {
        const active = timestamps.filter((at) => now - at < windowMs);
        if (active.length) requests.set(address, active);
        else requests.delete(address);
      }
    }

    next();
  };
}

/** Shape sent to clients (never leaks server paths). */
function publicJob(job: Job) {
  return {
    id: job.id,
    url: job.url,
    quality: job.quality,
    items: job.items,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    title: job.title,
    error: job.error,
    files: job.files,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}

function zipName(title: string | null): string {
  const clean = (title ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return clean || "grabber-download";
}

export function createApp(engine: Engine, options: AppOptions = {}) {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  const origins = (options.corsOrigins ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  app.use(
    "/api",
    cors({
      origin: origins.length ? origins : true,
      exposedHeaders: ["Content-Disposition", "Content-Length"],
      allowedHeaders: ["Content-Type", "X-Access-Key"],
    }),
  );
  app.use(express.json({ limit: "16kb" }));

  // Health check: used by Render and by the apps' "Test connection" button.
  app.get("/api/health", async (_req, res) => {
    let ytdlp = "missing";
    try {
      ytdlp = await engine.version();
    } catch {
      /* reported as missing */
    }
    const galleryDl = (await engine.galleryVersion().catch(() => null)) ?? "missing";
    res.json({ ok: true, ytdlp, galleryDl, needsKey: Boolean(options.accessKey), qualities: QUALITIES });
  });

  const hasValidAccessKey = (req: Request) => {
    if (!options.accessKey) return false;
    const given = req.get("x-access-key") ?? (typeof req.query.key === "string" ? req.query.key : "");
    return given === options.accessKey;
  };

  // Invalid supplied keys are rejected; callers without a key may use the public, rate-limited API.
  app.use("/api", (req, res, next) => {
    const given = req.get("x-access-key") ?? (typeof req.query.key === "string" ? req.query.key : "");
    if (options.accessKey && given && given !== options.accessKey) {
      return res.status(401).json({ error: "Wrong access key." });
    }
    if (options.accessKey && req.path === "/update" && given !== options.accessKey) {
      return res.status(401).json({ error: "An access key is required to update downloaders." });
    }
    next();
  });

  const publicInfoLimit = createIpRateLimiter(
    30,
    HOUR_MS,
    "Public link lookup limit reached (30 per IP per hour). Email wealthhajoh87@gmail.com for an access key.",
  );
  const publicJobLimit = createIpRateLimiter(
    5,
    HOUR_MS,
    "Public download limit reached (5 jobs per IP per hour). Email wealthhajoh87@gmail.com for an access key.",
  );
  const limitAnonymous = (limiter: RequestHandler): RequestHandler => (req, res, next) =>
    hasValidAccessKey(req) ? next() : limiter(req, res, next);

  app.get("/api/sites", async (_req, res, next) => {
    try {
      const sites = await engine.extractors();
      res.json({ count: sites.length, sites });
    } catch (e) {
      next(e);
    }
  });

  app.post("/api/update", async (_req, res, next) => {
    try {
      res.json({ message: await engine.selfUpdate(), version: await engine.version() });
    } catch (e) {
      next(e);
    }
  });

  app.post(
    "/api/info",
    limitAnonymous(publicInfoLimit),
    async (req, res, next) => {
      try {
        res.json(await engine.info(req.body?.url));
      } catch (e) {
        next(e);
      }
    },
  );

  app.post(
    "/api/jobs",
    limitAnonymous(publicJobLimit),
    (req, res, next) => {
      try {
        const job = engine.createJob(req.body?.url, req.body?.quality, req.body?.title, req.body?.items);
        res.status(201).json(publicJob(job));
      } catch (e) {
        next(e);
      }
    },
  );

  app.get("/api/jobs/:id", (req, res) => {
    const job = engine.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: "This download expired or doesn't exist." });
    res.json(publicJob(job));
  });

  app.get("/api/jobs/:id/files/:index", (req, res) => {
    const job = engine.getJob(req.params.id);
    if (!job || job.status !== "ready") return res.status(404).json({ error: "File not ready or expired." });
    const index = Number(req.params.index);
    const path = Number.isInteger(index) ? engine.filePath(job, index) : null;
    const file = job.files.find((f) => f.index === index);
    if (!path || !file) return res.status(404).json({ error: "File not found." });
    res.download(path, file.name);
  });

  // Every file of a job in one ZIP (built on the fly, no extra disk space).
  app.get("/api/jobs/:id/zip", (req, res) => {
    const job = engine.getJob(req.params.id);
    if (!job || job.status !== "ready") return res.status(404).json({ error: "Files not ready or expired." });
    const zip = new ZipFile();
    for (const f of job.files) {
      const path = engine.filePath(job, f.index);
      // Photos and videos are already compressed, so store them as-is (much faster).
      if (path) zip.addFile(path, f.name, { compress: false });
    }
    zip.end();
    res.attachment(`${zipName(job.title)}.zip`);
    res.type("application/zip");
    zip.outputStream.on("error", () => res.destroy());
    zip.outputStream.pipe(res);
  });

  app.delete("/api/jobs/:id", (req, res) => {
    engine.cancelJob(req.params.id);
    res.status(204).end();
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found." });
  });

  // Optional: serve the web app (PWA) from the same server.
  if (options.staticDir && existsSync(join(options.staticDir, "index.html"))) {
    const dir = resolve(options.staticDir);
    app.use(
      express.static(dir, {
        setHeaders(res, path) {
          if (path.endsWith("sw.js") || path.endsWith("index.html") || path.endsWith(".webmanifest")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      }),
    );
    // Single page app fallback (also handles /share from the Android share menu).
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api")) return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(join(dir, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.type("text").send("Grabber server is running. API is under /api");
    });
  }

  // Errors
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
    if (err && typeof err === "object" && "type" in err && (err as any).type === "entity.parse.failed") {
      return res.status(400).json({ error: "Bad request body." });
    }
    console.error(err);
    res.status(500).json({ error: "Something went wrong on the server." });
  });

  return app;
}

import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { createReposRouter } from "../src/routes/repos.js";

describe("GET /api/repos", () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.use("/api", createReposRouter());
  });

  it("returns the curated repo list with none first", async () => {
    const res = await request(app).get("/api/repos");

    expect(res.status).toBe(200);
    expect(res.body.repos).toEqual(["none"]);
  });
});

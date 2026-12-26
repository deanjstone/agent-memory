import { Router } from "express";

// The public cut ships no repo list: the owner's repo names are private. A deployment fills this
// list from its own config; "none" stays so a capture can be filed without a repo.
export const CURATED_REPOS = ["none"];

export function createReposRouter(): Router {
  const router = Router();

  router.get("/repos", (_req, res) => {
    res.status(200).json({ repos: CURATED_REPOS });
  });

  return router;
}
